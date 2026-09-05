import { Client, estypes } from "@elastic/elasticsearch";
import {
  textFragment,
  toolError,
  toolRefusal,
  type ToolResult,
} from "../toolResult.js";
import { budgeted, chunkedLines } from "../outputBudget.js";
import { rejectBulkTarget } from "./destructive.js";

/**
 * The two spellings that mean "every index there will ever be".
 *
 * A composable template is not applied to existing indices, which is what makes
 * this tool feel harmless — but it *is* applied to every index created
 * afterwards, and with a `priority` it outranks whatever the operator wrote.
 * `logs-*` is the normal use and stays allowed; these two are a cluster-wide
 * policy decision, which is not a thing a calling model should be able to make
 * by widening one argument.
 */
function matchesEveryIndex(pattern: string): boolean {
  const trimmed = pattern.trim();
  // A set of literals was the wrong shape, and it let `**` through: measured on
  // 9.1.0, a template with `index_patterns: ["**"]` applied
  // `number_of_replicas: 7` at priority 500 to a fresh, unrelated index. So the
  // test is on what the glob *matches*, not on how it is spelt — every
  // arrangement of `*` and `?` with nothing else in it matches every index
  // there will ever be, and `***` and `?*` are the same decision as `*`.
  //
  // `_all` stays, but for a different reason than the glob forms, and the
  // difference is worth stating because it was being asserted the wrong way
  // round. It is *not* a way to reach every index here: measured on 9.1.0,
  // `index_patterns: ["_all"]` is refused by the cluster outright — "index
  // pattern [_all] must not start with '_'". It is kept because a caller who
  // writes it means "everything", which is the decision this guard exists to
  // stop them making by accident, and saying so is more use than the cluster's
  // note about a leading underscore.
  return trimmed === "_all" || (trimmed.length > 0 && /^[*?]+$/.test(trimmed));
}

/** Said in two places — the pre-flight and the race that beats it. */
function alreadyExists(name: string): string {
  return (
    `An index template named "${name}" already exists, and this call would ` +
    `have replaced it rather than merged into it: every setting, mapping, ` +
    `alias and lifecycle rule you did not pass would be removed. Read it ` +
    `first with get_index_template, then call this again with the complete ` +
    `template and overwrite set.`
  );
}

export async function createIndexTemplate(
  esClient: Client,
  name: string,
  indexPatterns: string[],
  template: estypes.IndicesPutIndexTemplateIndexTemplateMapping,
  priority?: number,
  version?: number,
  overwrite?: boolean
): Promise<ToolResult> {
  try {
    const everything = indexPatterns.find(matchesEveryIndex);
    if (everything !== undefined) {
      return toolRefusal(
        `Refusing the index pattern "${everything}": it matches every index the ` +
          `cluster will create from now on, so this template would become the ` +
          `default for all of them. Name the families it is meant for, such as ` +
          `["logs-*"].`
      );
    }

    // Typing the request means a misspelt key fails to compile rather than at
    // the cluster.
    const request: Omit<
      estypes.IndicesPutIndexTemplateRequest,
      "body" | "querystring"
    > = {
      name,
      index_patterns: indexPatterns,
      // Passed through whole. Rebuilding it from `settings`, `mappings` and
      // `aliases` dropped everything else a template can carry — `lifecycle`
      // above all, so a caller's ILM retention never reached the cluster while
      // the tool answered "created successfully".
      template,
      // `putIndexTemplate` replaces; it does not merge. Without `create` an
      // incomplete call silently erased an operator's settings, mapping and
      // retention and still reported success, so replacing is now something a
      // caller asks for rather than the default.
      ...(overwrite ? {} : { create: true }),
    };

    if (priority !== undefined) {
      request.priority = priority;
    }

    if (version !== undefined) {
      request.version = version;
    }

    // Asked before the write, not inferred from the failure afterwards. What
    // matters to the caller is not that the name is taken — the cluster says
    // that much — but that this call replaces rather than merges, so a
    // `lifecycle` block they did not pass would be gone. That is worth a round
    // trip, and it is the sentence the raw error does not contain.
    if (!overwrite) {
      const existing = await esClient.indices.getIndexTemplate(
        { name },
        { ignore: [404] }
      );
      if ((existing.index_templates ?? []).length > 0) {
        return toolRefusal(alreadyExists(name));
      }
    }

    const response = await esClient.indices.putIndexTemplate(request);

    return {
      content: [
        textFragment(
          overwrite
            ? `Index template "${name}" written, replacing any template of that name.`
            : `Index template "${name}" created.`
        ),
        textFragment(`Index patterns: ${indexPatterns.join(", ")}`),
        textFragment(
          response.acknowledged
            ? "Template was acknowledged by the cluster."
            : "Template was not acknowledged. Check cluster status."
        ),
      ],
    };
  } catch (error) {
    // Deliberately still the message, and narrowed to the one case the
    // pre-flight above cannot cover: two calls racing for the same name. The
    // structured fields do not carry this — measured on 9.1.0, a duplicate
    // template answers `400 illegal_argument_exception`, the same type an
    // invalid pattern gets, with the distinguishing fact only in the prose. So
    // keying on `error.type` would either match far too much or, as a first
    // attempt did, match nothing and turn this branch off in silence.
    const status = (error as { statusCode?: unknown }).statusCode;
    const message = error instanceof Error ? error.message : String(error);
    if (!overwrite && status === 400 && /already exists/i.test(message)) {
      return toolRefusal(alreadyExists(name));
    }
    return toolError("Create index template failed", error);
  }
}

export async function getIndexTemplate(
  esClient: Client,
  name?: string
): Promise<ToolResult> {
  try {
    const params: { name?: string } = {};
    if (name) {
      params.name = name;
    }

    // Elasticsearch answers a missing named template with 404. Tolerating it
    // turns that into the "no template found" message below instead of an
    // `Error:` fragment. The cast is what keeps that honest: on the tolerated
    // 404 the cluster returns an error document, so `index_templates` is absent
    // at runtime while the generated type declares it required.
    const response = (await esClient.indices.getIndexTemplate(params, {
      ignore: [404],
    })) as Partial<estypes.IndicesGetIndexTemplateResponse>;

    const templates = response.index_templates ?? [];

    if (templates.length === 0) {
      return {
        content: [
          textFragment(
            name
              ? `No template found with name "${name}"`
              : "No index templates found"
          )
        ],
      };
    }

    const described = templates
      .map((template) => {
        const patterns = template.index_template.index_patterns || [];
        const version = template.index_template.version || "Not specified";
        // `??`, not `||`: priority 0 is a real value — it is the priority a
        // template gets when the operator wants every other template to win —
        // and `||` reported it as "Not specified", which is the one answer that
        // makes a caller set it again.
        const priority = template.index_template.priority ?? "Not specified";

        const patternsText = Array.isArray(patterns)
          ? patterns.join(", ")
          : patterns;

        return (
          `Template: ${template.name}\nIndex patterns: ${patternsText}\n` +
          `Version: ${version}\nPriority: ${priority}`
        );
      })
      .join("\n\n");

    // Budgeted, and chunked rather than one fragment per template. Measured on
    // 500 templates: 57 183 bytes across 500 fragments, where one fragment per
    // template also made the trim granularity one template — fine — but left
    // the count nowhere a caller could read it once the trim happened. The
    // count is now the summary, so a shortened list still says how many
    // templates the cluster holds.
    return budgeted({
      summary: [
        textFragment(
          `${templates.length} index template${templates.length === 1 ? "" : "s"}`
        ),
      ],
      detail: chunkedLines(described),
      hint: "Pass `name` to fetch one template instead of every one.",
    });
  } catch (error) {
    return toolError("Get index template failed", error);
  }
}

/**
 * Delete one composable index template.
 *
 * Registered in the destructive set, and guarded like the rest of it. The API
 * takes `Names` — the client's own generated documentation says "Comma-separated
 * list of index template names used to limit the request. Wildcard (*)
 * expressions are supported" — so an unguarded `*` here deletes every
 * composable template on the cluster, and Elasticsearch acknowledges it without
 * a word. The guard is the same one the three tools in `destructive.ts` call,
 * for the same reason: `ES_ALLOW_DESTRUCTIVE` says deleting is permitted here,
 * not that a pattern may decide the blast radius.
 */
export async function deleteIndexTemplate(
  esClient: Client,
  name: string
): Promise<ToolResult> {
  try {
    const refusal = rejectBulkTarget(name, "template", "templates");
    if (refusal) {
      return toolRefusal(refusal);
    }

    const response = await esClient.indices.deleteIndexTemplate({ name });

    return {
      content: [
        textFragment(
          response.acknowledged
            ? `Index template "${name}" deleted successfully.`
            : `Index template delete request sent, but not acknowledged. Check cluster status.`
        ),
      ],
    };
  } catch (error) {
    return toolError("Delete index template failed", error);
  }
}
