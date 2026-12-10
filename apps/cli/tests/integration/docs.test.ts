"use strict";
import {
  runDocGuideExamples,
  runDocLanguageExamples,
  withDocTemp,
} from "./support/docexamples";

withDocTemp((temp) => {
  runDocGuideExamples(temp);
  runDocLanguageExamples(
    temp,
    (file) => file !== "worlds.md" && file !== "structures.md",
  );
  console.log(
    "Published guide and core language examples compile, build and verify",
  );
});
