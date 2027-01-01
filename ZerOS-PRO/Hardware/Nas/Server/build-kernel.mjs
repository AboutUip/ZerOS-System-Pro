#!/usr/bin/env node
import { runBuildCli } from "./build-guest.mjs";

await runBuildCli("build-kernel");
