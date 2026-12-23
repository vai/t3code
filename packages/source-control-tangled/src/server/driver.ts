import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";

import * as SpindleLogs from "./spindleLogs.ts";
import * as TangledApi from "./TangledApi.ts";
import * as TangledPullRequestProvider from "./TangledPullRequestProvider.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

const makeInstance = Effect.all({
  sourceControl: TangledSourceControlProvider.make,
  discovery: TangledSourceControlProvider.makeDiscovery,
  pullRequests: TangledPullRequestProvider.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, Layer.merge(TangledApi.layer, SpindleLogs.layer)),
});
