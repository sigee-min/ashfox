"use strict";
import { runDocLanguageExamples, withDocTemp } from "./support/docexamples";

withDocTemp((temp) => {
  runDocLanguageExamples(
    temp,
    (file) => file === "worlds.md" || file === "structures.md",
  );
  console.log(
    "Published structure and world language examples compile, build and verify",
  );
});
