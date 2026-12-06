// Fixture for tests/unit/tools/stryker-directive-check.test.ts's checkFiles decoding test: a
// deliberately misplaced Stryker directive whose reason holds a non-ASCII character, so a file
// read with the wrong encoding shows up in the problem message. Excluded from scanRepoFiles()
// (which only globs src/ and tools/) and from stryker.conf.mjs's mutate glob.
const _nonAscii = 1
  // Stryker disable next-line ArithmeticOperator: café
  + 2;
