// Core bridge: sets globalThis.__core BEFORE the UI bundle evaluates.
//
// ES modules evaluate imported modules in import order, so main.js imports THIS
// module before it imports ./app-core.generated.js. That guarantees __core is
// populated by the time the UI bundle's IIFE runs and calls into it.
import * as money from "./core/money.js";
import * as fees from "./core/fees.js";
import * as tax from "./core/tax.js";
import * as fifo from "./core/fifo.js";
import * as backupCrypto from "./core/backup-crypto.js";
import * as txnSchema from "./core/txn-schema.js";
import * as masterSchema from "./core/master-schema.js";
import * as connections from "./core/connection-manifest.js";
import * as planApply from "./core/plan-apply.js";
import * as sectorIconMod from "./core/sector-icon.js";
import * as marketSession from "./core/market-session.js";
import * as divcalMerge from "./core/divcal-merge.js";
import * as dividendForecast from "./core/dividend-forecast.js";
import * as valueHistory from "./core/value-history.js";
import * as signalMath from "./core/signal-math.js";
import * as portfolioModel from "./core/portfolio-model.js";
import * as signalScorecard from "./core/signal-scorecard.js";
import {
  FP_DEFAULT,
  FP_PEA_DEFAULT,
  BROKER_DEFAULTS,
  DIVTAX_DEFAULT,
  IPO_DEFAULT,
} from "./core/config.js";

globalThis.__core = {
  money,
  fees,
  tax,
  fifo,
  backupCrypto,
  txnSchema,
  masterSchema,
  connections,
  planApply,
  sectorIcon: sectorIconMod.sectorIcon,
  marketSession,
  divcalMerge,
  dividendForecast,
  valueHistory,
  signalMath,
  portfolioModel,
  signalScorecard,
  defaults: {
    FP_DEFAULT,
    FP_PEA_DEFAULT,
    BROKER_DEFAULTS,
    DIVTAX_DEFAULT,
    IPO_DEFAULT,
  },
};
