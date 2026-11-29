#!/usr/bin/env bun
// `agent-browser …` = `agent browser …`.
import { launch } from "../src/native.ts";

await launch("browser");
