/**
 * One listed tool for a name that several running images list. A host has one
 * definition for each name, while each image has its own, and two images may
 * define a tool differently: they hold other code, or serve another project.
 */
import { isDeepStrictEqual } from "node:util";
import type { Tool } from "@modelcontextprotocol/server";
import { texts } from "../answers/index.js";

type InputSchema = Tool["inputSchema"];

/** What of a tool says how it is called and what it does. */
function definition({ title, description, inputSchema, outputSchema, annotations }: Tool): object {
  return { title, description, inputSchema, outputSchema, annotations };
}

/** The definitions that differ from those before them. */
function distinct<T>(all: readonly T[], compared: (each: T) => unknown = (each) => each): T[] {
  return all.filter((each, index) => !all.slice(0, index).some((before) => isDeepStrictEqual(compared(before), compared(each))));
}

/** Whether the images define the tool differently. */
export function definedDifferently(tools: readonly Tool[]): boolean {
  return distinct(tools, definition).length > 1;
}

/**
 * The tool as it is true of every image that lists it: it takes the arguments
 * any takes, requires those all require, and warns of what one alone can do.
 * One that all define alike is as they define it.
 */
export function sharedTool(tools: readonly Tool[]): Tool {
  const [first] = tools;
  if (!definedDifferently(tools)) {
    return first;
  }
  const { outputSchema, annotations: _annotations, ...rest } = first;
  return {
    ...rest,
    description: [texts.definedDifferently(), first.description ?? ""].join(" ").trim(),
    inputSchema: sharedSchema(tools.map((tool) => tool.inputSchema)),
    // A host checks an answer against it.
    ...(outputSchema !== undefined && tools.every((tool) => isDeepStrictEqual(tool.outputSchema, outputSchema)) ? { outputSchema } : {}),
    annotations: sharedAnnotations(tools.map((tool) => tool.annotations ?? {})),
  };
}

/** What can be put together of a schema; another keyword, as `$defs` or `oneOf`, holds for its own schema only. */
const joined = new Set(["$schema", "type", "title", "description", "properties", "required", "additionalProperties"]);

function sharedSchema(schemas: readonly InputSchema[]): InputSchema {
  const [first, ...others] = distinct(schemas);
  if (others.length === 0) {
    return first;
  }
  const all = [first, ...others];
  if (all.some((schema) => Object.keys(schema).some((key) => !joined.has(key)))) {
    return { type: "object" };
  }
  const names = new Set(all.flatMap((schema) => Object.keys(schema.properties ?? {})));
  const properties = [...names].map((name) => {
    const given = all.flatMap(({ properties = {} }) => (Object.hasOwn(properties, name) ? [properties[name]] : []));
    const kinds = distinct(given, undescribed);
    return [name, kinds.length === 1 ? kinds[0] : { anyOf: kinds }] as const;
  });
  return {
    type: "object",
    properties: Object.fromEntries(properties) as InputSchema["properties"],
    required: (first.required ?? []).filter((name) => others.every((schema) => schema.required?.includes(name))),
    ...(all.every((schema) => schema.additionalProperties === false) ? { additionalProperties: false } : {}),
  };
}

/** An argument's schema without its description, which changes nothing of what it takes. */
function undescribed(schema: unknown): unknown {
  if (typeof schema !== "object" || schema === null) {
    return schema;
  }
  const { description: _description, ...rest } = schema as Record<string, unknown>;
  return rest;
}

/** The hints that hold for every image: one not given counts as the protocol's default, the least safe. */
function sharedAnnotations(all: ReadonlyArray<NonNullable<Tool["annotations"]>>): NonNullable<Tool["annotations"]> {
  return {
    readOnlyHint: all.every((each) => each.readOnlyHint === true),
    destructiveHint: all.some((each) => each.readOnlyHint !== true && each.destructiveHint !== false),
    idempotentHint: all.every((each) => each.readOnlyHint === true || each.idempotentHint === true),
    openWorldHint: all.some((each) => each.openWorldHint !== false),
  };
}
