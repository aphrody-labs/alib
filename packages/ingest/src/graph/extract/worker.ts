// Worker entry: extract a batch of files and post the results back.
import { extractFile } from "./file.ts";

declare const self: Worker;

self.onmessage = (
  ev: MessageEvent<{
    root: string;
    jobs: { i: number; rel: string; abs: string }[];
  }>,
) => {
  const { root, jobs } = ev.data;
  const out = jobs.map((j) => ({
    i: j.i,
    result: extractFile(j.rel, j.abs, root),
  }));
  self.postMessage(out);
};
