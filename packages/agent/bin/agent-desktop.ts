#!/usr/bin/env bun
// `agent-desktop …` = `agent desktop …`.
import { launch } from "../src/native.ts";

await launch("desktop");
