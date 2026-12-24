#!/usr/bin/env node
import { runPhisSite } from "./main.mts";

process.exitCode = await runPhisSite(process.argv.slice(2));
