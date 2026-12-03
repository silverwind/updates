import {nodeCli, nodeLib} from "tsdown-config-silverwind";
import {defineConfig} from "tsdown";
import {basename} from "node:path";

export default defineConfig([
  nodeCli({
    url: import.meta.url,
    entry: ["index.ts", "api.ts"],
    outputOptions: {
      chunkFileNames: "[name].js",
      codeSplitting: {
        groups: [{
          name: "shared",
          test: (id: string) => !["index.ts", "dns.ts", "prewarm.ts"].includes(basename(id)), // the entry and the lazily-imported dns/prewarm chunks stay out of the hot-path shared chunk
        }],
      },
    },
  }),
  nodeLib({
    url: import.meta.url,
    entry: ["api.ts"],
    clean: false,
    dts: {dtsOnly: true},
  }),
]);
