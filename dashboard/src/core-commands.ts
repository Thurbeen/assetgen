import type { TitleOf } from "../../core/src/runner/titles.ts";
import { NAME } from "../../core/src/compat.ts";
import { usd } from "../../core/src/estimate.ts";
import { queueFinalImages } from "../../core/src/final-cli.ts";
import { type FinalReport, finalReport, finalReportLines } from "../../core/src/final.ts";
import { GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { type RentalInstance, type RentalsReport, rentalsReport } from "../../core/src/rentals-report.ts";
import { reportLines, type VerifyReport, verifyStore } from "../../core/src/verify.ts";
import { type Watched, watchdog, watchdogLines } from "../../core/src/watchdog.ts";
import type { Command } from "./cli.ts";
import { jsonFile, wrongUsage } from "./input.ts";
import { absolute } from "./pictures.ts";
import { checkDraft } from "./pipeline.ts";
import { commandIn, storeOf } from "./scope.ts";

type Spend = RentalsReport & { not_deleted: string[]; watchdog: string };

const isUp = ({ state }: RentalInstance) => state !== "deleted";

const HEADING_WIDTH = 14;
const row = (heading: string, text: string) => `${heading.padEnd(HEADING_WIDTH)}${text}`;

const paidTimeText = ({ seconds, paid_time: time }: RentalInstance) =>
  time === null
    ? ""
    : `; the card computed ${Math.round(time.compute_share * 100)} % of ${Math.round(seconds)} s paid: ${(
        [
          ["start-up", time.startup],
          ["load", time.model_load],
          ["compute", time.compute],
          ["waiting", time.waiting],
        ] as const
      )
        .map(([part, spent]) => `${part} ${Math.round(spent)} s`)
        .join(", ")}; files moved for ${Math.round(time.sending)} s, mostly beside it`;

const machineRow = (machine: RentalInstance, watchdogCommand: string) =>
  row(
    isUp(machine) ? "not deleted" : "machine",
    `${machine.name}  ${machine.gpu_type} for ${machine.batch}, ${usd(machine.cost)}${
      isUp(machine)
        ? machine.forgotten
          ? ` so far, and no run uses it: ${watchdogCommand} deletes it`
          : " so far, in use by a run"
        : ", deleted"
    }${paidTimeText(machine)}`,
  );

function spendLines({
  enabled,
  ceiling,
  spent,
  remaining,
  accounts,
  instances,
  unreadable,
  watchdog: watchdogCommand,
}: Spend): string[] {
  const limit =
    ceiling === null ? "spent, no ceiling" : `spent of ${usd(ceiling)}, ${usd(Math.max(0, remaining ?? 0))} remains`;
  return [
    row("spend", `rentals ${enabled ? "on" : "off"}, ${usd(spent)} ${limit}`),
    ...accounts.map((account) =>
      row(
        "account",
        `${account.id}  ${usd(account.spent)}${account.ceiling === null ? "" : ` of ${usd(account.ceiling)}`}${account.enabled ? "" : ", disabled"}`,
      ),
    ),
    ...instances.map((machine) => machineRow(machine, watchdogCommand)),
    ...unreadable.map((file) => row("unknown", `${file} cannot be read: its machine may still be up`)),
  ];
}

type PipelineCheck = ReturnType<typeof checkDraft>;
type LocatedReport = Omit<FinalReport, "images"> & { images: (FinalReport["images"][number] & { picture: string })[] };

export const CORE_COMMANDS: Record<string, Command> = {
  "final queue": {
    usage: "final queue",
    help: "queue one rented batch of concept images: one per row of --list FILE, or else one per picked preview of each --asset ID (repeats) or of all. Also --gpu TYPE, or --any-gpu for every listed type that holds the model, the cheapest first, up to --max-price USD per hour; --max-cost USD, --revision SHA, --as-written; --hold rents nothing until it is released with batch resume, and a run an agent starts is still held to the agent cap",
    run: async ({ values, scope }) => {
      const { config, agentTask } = scope();
      const project = config.project ?? GENERIC_PROJECT;
      const queued = await queueFinalImages(config.store, { ...values, project }, agentTask, wrongUsage);
      return {
        ...queued,
        dry_run: commandIn(scope(), `batch run ${queued.added} --dry-run`),
        ...(values.hold ? { release: commandIn(scope(), `batch resume ${queued.added}`) } : {}),
      };
    },
    line: (
      {
        added,
        assets,
        dry_run,
        release,
      }: {
        added: string;
        assets: string[];
        dry_run: string;
        release?: string;
      },
      titleOf: TitleOf,
    ) =>
      [
        `batch ${titleOf(added)}: ${assets.length} final images${release ? `, on hold: ${release} releases it` : ""}`,
        `its cost: ${dry_run}`,
      ].join("\n"),
  },
  "final report": {
    usage: "final report BATCH",
    help: "each final image of BATCH with its picture, preview, seed and reviewer, the measured cost and the model's licence",
    run: ({ args: [batch], scope }): LocatedReport => {
      const { config } = scope();
      const report = finalReport(storeOf(scope()), batch as string);
      return {
        ...report,
        images: report.images.map((image) => ({ ...image, picture: absolute(config, image.file) })),
      };
    },
    line: (report: LocatedReport) =>
      finalReportLines({
        ...report,
        images: report.images.map((image) => ({ ...image, file: image.picture })),
      }).join("\n"),
  },
  "rental spend": {
    usage: "rental spend",
    help: "what rented machines cost against the ceiling, per account and per machine, and the machines with no deletion on record",
    run: ({ scope }): Spend => {
      const report = rentalsReport(storeOf(scope()));
      return {
        ...report,
        not_deleted: report.instances.filter(isUp).map(({ name }) => name),
        watchdog: commandIn(scope(), "rental watchdog"),
      };
    },
    line: (spend: Spend) => spendLines(spend).join("\n"),
  },
  "rental watchdog": {
    usage: "rental watchdog",
    help: "delete the rented machines of this store that outlived the batch that created them; a machine a run still uses is kept, and exit 1 means the provider could not be asked or a deletion failed",
    run: ({ scope }) => {
      return watchdog(storeOf(scope()), scope().env, (message) => console.error(`${NAME}: ${message}`));
    },
    line: (watched: Watched) => watchdogLines(watched).join("\n"),
    failed: (watched: Watched) => !watched.ok,
  },
  "store verify": {
    usage: "store verify",
    help: "recompute the sha256 of every file a manifest names; exit 1 when a file is missing or differs, or a manifest breaks the contract",
    run: ({ scope }) => verifyStore(storeOf(scope())),
    line: (report: VerifyReport) => reportLines(report).join("\n"),
    failed: (report: VerifyReport) => !report.ok,
  },
  "pipeline check": {
    usage: "pipeline check FILE",
    help: "the errors and warnings of a pipeline file, without saving it; needs no project, and exits 1 on an error",
    run: ({ args: [file] }) => checkDraft({ pipeline: jsonFile(file as string) }),
    line: ({ problems }: PipelineCheck) =>
      problems
        .map((problem) => `${problem.level}: ${"stage" in problem ? `${problem.stage}: ` : ""}${problem.text}`)
        .join("\n") || "no problem",
    failed: ({ problems }: PipelineCheck) => problems.some(({ level }) => level === "error"),
  },
};
