---
kind: upgrade-guide
description: "A glob pattern containing a slash now starts at the supplied search directory."
---

# Match glob patterns from the search directory

English | [中文](guide.zh.md)

## Change

When `glob` receives both `path` and a pattern with a slash, it now matches the pattern from that directory. Calls that repeated the directory name in the pattern can return an empty result. Result paths still use the Session working directory as their origin.

## Migration

1. For a file such as `src/nested/example.ts`, change `{"path":"src","pattern":"src/nested/*.ts"}` to `{"path":"src","pattern":"nested/*.ts"}`.
2. Pass a directory in `path`. On Windows, use an absolute path for a directory on another drive. A drive-relative path such as `D:src` fails when the Session runs on a different drive.
3. Check that the search returns the example file and excludes `src/nested/deeper/example.ts`. Use the returned path for the next filesystem call.
