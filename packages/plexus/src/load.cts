// Apart from `start.cts`, because the oldest Nodes cannot read an `import()`.
import("./cli.js").catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
