export interface Resource {
  kind: "url" | "file";
  title: string;
  value: string;
}

export interface Checkpoint {
  id: string;
  created_at: string;
  note: string;
  resources: Resource[];
  source: "demo_fixture" | "tracker";
  warnings?: string[];
}

export interface RestorePlan {
  plan_id: string;
  checkpoint_id: string;
  targets_text: string;
  resources: Resource[];
}

export interface RestoreResult {
  opened: string[];
  failed: Array<{ target: string; error: string }>;
  simulated: boolean;
}

export interface RecentContext {
  checkpoints: Checkpoint[];
  period_minutes: number;
  from?: string;
  to?: string;
  last_checkpoint: Checkpoint | null;
  sessions: Array<{
    app: string;
    bundle_id: string;
    project: string | null;
    files: string[];
    tabs: Array<{ title: string; url: string }>;
    duration_seconds: number;
    session_count: number;
    last_active_at: string;
  }>;
  tracking_enabled: boolean;
  tracking_status: { paused: boolean | null; process_running: boolean | null };
  warnings: string[];
}

// Keep VoiceOS-specific cards out of team storage / tracker / executor modules.
// A plan must be resolved from storage before VoiceOS presents confirmation.
// Only the confirmed subset of that immutable plan may be executed.
export interface DecisionBackend {
  readonly mode: "demo" | "live";
  saveCheckpoint(note: string): Promise<Checkpoint>;
  getRecentContext(minutes: number): Promise<RecentContext>;
  getRestorePlan(checkpointId?: string): Promise<RestorePlan>;
  restoreWorkspace(planId: string, targetsText: string): Promise<RestoreResult>;
}
