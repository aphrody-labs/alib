#!/usr/bin/env bun
// `agent <engine> …`: desktop apps or web pages, through the native agent binary.
import { launch } from "../src/native.ts";

await launch();
