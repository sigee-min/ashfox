const limit = 32;

interface Branch {
  readonly path: string;
  length: number;
  next?: Branch;
}

/** One traversal. A completed unit contributes its longest suffix on every incoming edge. */
export class ImportDepth {
  private readonly active = new Set<string>();
  private readonly stack: Branch[] = [];
  private readonly completed = new Map<string, Branch>();

  constructor(
    private readonly cycleError: (path: string) => Error,
    private readonly depthError: (path: string, limit: number) => Error,
  ) {}

  visit(path: string, expand: () => void): void {
    if (this.active.has(path)) throw this.cycleError(path);
    const remaining = limit - this.stack.length;
    if (!remaining) throw this.depthError(path, limit);

    let branch = this.completed.get(path);
    if (!branch) {
      branch = { path, length: 1 };
      this.active.add(path);
      this.stack.push(branch);
      expand();
      this.stack.pop();
      this.active.delete(path);
      this.completed.set(path, branch);
    }
    if (branch.length > remaining) {
      // Identify the same first out-of-bounds unit as an uncached traversal.
      for (let i = 0; i < remaining; i++) branch = branch.next!;
      throw this.depthError(branch.path, limit);
    }
    const parent = this.stack.at(-1);
    if (parent && parent.length <= branch.length) {
      parent.length = branch.length + 1;
      parent.next = branch;
    }
  }
}
