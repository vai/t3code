import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";

import * as TangledApi from "./TangledApi.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

// Reviewing pull requests in T3 Code comes later; until then they are linked, listed and opened.
const makeInstance = Effect.all({
  sourceControl: TangledSourceControlProvider.make,
  discovery: TangledSourceControlProvider.makeDiscovery,
  pullRequests: Effect.succeed(null),
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, TangledApi.layer),
});
