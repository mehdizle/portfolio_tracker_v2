// Highcharts, bundled by Vite from the npm package (pinned in package.json,
// tracked by Dependabot) instead of loaded from a CDN at runtime. Bundling
// means no third-party script origin in the CSP and no unverified remote code.
//
// The UI bundle reads the `Highcharts` global, so this module must be imported
// BEFORE app-core.generated.js (src/main.js does). Since v12 the modules
// register themselves on the core when imported.
import Highcharts from "highcharts";
import "highcharts/highcharts-more";
import "highcharts/modules/accessibility";
globalThis.Highcharts = Highcharts;
