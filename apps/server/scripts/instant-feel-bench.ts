#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsoleInEffect:off globalConsole:off - prints a report for a person.
/**
 * Measures how fast a real server answers on the data of a busy coordinator machine.
 * See docs/operations/development.md.
 */
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import { instantFeelFixture } from "../integration/InstantFeelFixture.integration.ts";
import {
  FIXTURE_SHAPES,
  type FixtureSize,
} from "../integration/LargeDatabaseFixture.integration.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    dir: { type: "string" },
    size: { type: "string", default: "coordinator" },
    seed: { type: "string", default: "1" },
    "generate-only": { type: "boolean", default: false },
  },
});
const isSize = (value: string): value is FixtureSize => Object.hasOwn(FIXTURE_SHAPES, value);
const { size } = values;
const seed = Number(values.seed);
if (values.dir === undefined || !isSize(size) || !Number.isInteger(seed) || seed <= 0) {
  throw new Error("Usage: node instant-feel-bench.ts --dir DIRECTORY [--generate-only]");
}

const fixture = await Effect.runPromise(
  instantFeelFixture(NodePath.resolve(values.dir), size, seed).pipe(
    Effect.provide(Layer.succeed(Logger.CurrentLoggers, new Set())),
  ),
);
console.log("Database:", fixture.database);
console.log("Linked agents:", fixture.registry);
console.log("Shape:", fixture.manifest.counts);
