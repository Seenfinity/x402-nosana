// Persistent record of every paid GPU deployment, so refunds survive restarts.
// A JSON file in STATE_DIR, written atomically (temp file + rename). One
// gateway process owns the file.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type DeploymentState =
  | "creating" // paid, Nosana deployment being created
  | "starting" // created and started, waiting for a node to run the job
  | "running" // job is running on a GPU
  | "stopping" // stop requested by the agent
  | "ended" // job finished; usage measured, refund due or done
  | "failed"; // never ran; full refund due or done

export interface RefundRecord {
  amount: string; // USDC base units
  status: "pending" | "sending" | "sent" | "skipped" | "manual";
  signature?: string;
  lastValidBlockHeight?: string;
  note?: string;
  updatedAt: string;
}

export interface DeploymentRecord {
  id: string;
  tokenHash: string;
  state: DeploymentState;
  market: string; // market address
  marketName: string;
  hours: number;
  /** What the agent paid, in USDC base units. */
  paidAmount: string;
  payer: string | null;
  paymentTx: string;
  nosanaDeploymentId?: string;
  url?: string | null;
  jobId?: string;
  jobStart?: number; // unix seconds
  jobEnd?: number; // unix seconds
  usedSeconds?: number;
  chargedAmount?: string;
  refund?: RefundRecord;
  /** True once the Nosana deployment has been archived. */
  archived?: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export class DeploymentStore {
  private readonly file: string;
  private records = new Map<string, DeploymentRecord>();

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "deployments.json");
    if (existsSync(this.file)) {
      const list = JSON.parse(readFileSync(this.file, "utf8")) as DeploymentRecord[];
      for (const r of list) this.records.set(r.id, r);
    }
  }

  get(id: string): DeploymentRecord | undefined {
    return this.records.get(id);
  }

  all(): DeploymentRecord[] {
    return [...this.records.values()];
  }

  /** Records that still need attention: not finished, a refund not yet settled, or not yet archived on Nosana. */
  open(): DeploymentRecord[] {
    return this.all().filter(
      (r) =>
        !(r.state === "ended" || r.state === "failed") ||
        (r.refund && (r.refund.status === "pending" || r.refund.status === "sending")) ||
        (!!r.nosanaDeploymentId && !r.archived),
    );
  }

  put(record: DeploymentRecord): DeploymentRecord {
    record.updatedAt = new Date().toISOString();
    this.records.set(record.id, record);
    this.flush();
    return record;
  }

  update(id: string, patch: Partial<DeploymentRecord>): DeploymentRecord {
    const current = this.records.get(id);
    if (!current) throw new Error(`unknown deployment ${id}`);
    return this.put({ ...current, ...patch });
  }

  private flush(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.all(), null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
