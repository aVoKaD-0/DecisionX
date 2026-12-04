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

// Keep VoiceOS-specific cards out of team storage / tracker / executor modules.
// A plan must be resolved from storage before VoiceOS presents confirmation.
// Only the confirmed subset of that immutable plan may be executed.
export interface DecisionBackend {
  readonly mode: "demo" | "live";
  saveCheckpoint(note: string): Promise<Checkpoint>;
  getRecentContext(minutes: number): Promise<{ checkpoints: Checkpoint[]; tracking_enabled: boolean }>;
  getRestorePlan(checkpointId?: string): Promise<RestorePlan>;
  restoreWorkspace(planId: string, targetsText: string): Promise<RestoreResult>;
}
