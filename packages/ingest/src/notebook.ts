// gitingest `utils/notebook.py`: a Jupyter notebook rendered as a Python script.

type Cell = {
  cell_type: string;
  source: string | string[];
  outputs?: Output[];
};
type Output = {
  output_type: string;
  text?: string | string[];
  data?: Record<string, string | string[]>;
  ename?: string;
  evalue?: string;
};

// Python `list += str` extends by characters; keep that so output matches.
const lines = (v: string | string[] | undefined): string[] => (Array.isArray(v) ? v : [...(v ?? "")]);
const joined = (v: string | string[]): string => (Array.isArray(v) ? v.join("") : v);

function extractOutput(output: Output): string[] {
  const t = output.output_type;
  if (t === "stream") return lines(output.text);
  if (t === "execute_result" || t === "display_data") {
    const plain = output.data?.["text/plain"];
    if (plain === undefined) throw new Error("'text/plain'");
    return lines(plain);
  }
  if (t === "error") return [`Error: ${output.ename}: ${output.evalue}`];
  throw new Error(`Unknown output type: ${t}`);
}

function processCell(cell: Cell): string | null {
  const t = cell.cell_type;
  if (t !== "markdown" && t !== "code" && t !== "raw") throw new Error(`Unknown cell type: ${t}`);
  let s = joined(cell.source);
  if (!s) return null;
  if (t !== "code") return `"""\n${s}\n"""`;
  if (cell.outputs?.length) s += "\n# Output:\n#   " + cell.outputs.flatMap(extractOutput).join("\n#   ");
  return s;
}

export function processNotebook(text: string): string {
  let nb: { cells?: Cell[]; worksheets?: { cells: Cell[] }[] };
  try {
    nb = JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON in notebook");
  }
  const cells = nb.worksheets?.length ? nb.worksheets.flatMap((w) => w.cells) : nb.cells;
  if (!cells) throw new Error("'cells'");
  const out = ["# Jupyter notebook converted to Python script."];
  for (const c of cells) {
    const s = processCell(c);
    if (s) out.push(s);
  }
  return out.join("\n\n") + "\n";
}
