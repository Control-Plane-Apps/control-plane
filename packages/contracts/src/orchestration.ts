import { QuietThreadState, QuietEvidence } from "./quietThread.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import { AgentWorkloadEstimate } from "./agentPlacement.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ProviderOptionSelections } from "./model.ts";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import {
  ApprovalRequestId,
  CheckpointRef,
  ClientSurface,
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderItemId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  TurnId,
} from "./baseSchemas.ts";
import {
  PeerMessageLimits,
  ProjectAssistant,
  ProjectAssistantPatch,
  ProjectScheduleAgentChange,
  ProjectScheduleId,
  ProjectScheduleRun,
} from "./assistants.ts";
import {
  ProjectStatus,
  StatusResponse,
  ProjectStatusChange,
  ProjectStatusUpdate,
  ProjectStatusClosedAs,
  ProjectStatusDeadlineOutcome,
  ProjectStatusId,
  StatusRemoteAgent,
} from "./projectStatus.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ReachRemoteActor } from "./reach.ts";
import { OrchestrationRemoteUserMessageSource } from "./remoteUserSource.ts";
import {
  Task,
  TaskHandoff,
  TaskHandoffDelivery,
  TaskHome,
  TaskHorizon,
  TaskId,
  TaskImportSource,
  TaskIntent,
  TaskLinks,
  TaskLocalDate,
  TaskOrderKey,
  TaskPatch,
  TaskRecurrence,
  TaskDeleteScope,
  TaskStatus,
} from "./tasks.ts";
import {
  PullRequestActor,
  PullRequestChecksState,
  PullRequestMergeability,
  PullRequestReviewDecision,
  PullRequestState,
} from "./pullRequest.ts";

export const ORCHESTRATION_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getWorkflowScript: "orchestration.getWorkflowScript",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  searchThreads: "orchestration.searchThreads",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
} as const;

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;
export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

/**
 * `ModelSelection` — selection of a model on a configured provider instance.
 *
 * The routing key is `instanceId` (a user-defined slug identifying one
 * configured provider instance). Drivers, credentials, working-directory
 * bindings, and any other per-instance state are recovered from the
 * runtime registry via the instance id.
 *
 * Wire legacy: persisted selections produced before the driver/instance
 * split carried a `provider: <driver-id>` field instead. The schema absorbs
 * that shape via a pre-decoding transform — `{provider, model}` is promoted
 * to `{instanceId: defaultInstanceIdForDriver(provider), model}`. No
 * post-decode compatibility code lives in the runtime; the transform is the
 * only compat surface.
 */
const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

// Source shape for persisted legacy payloads. Fields are typed as
// `Schema.Unknown` so malformed drafts still make it into the transform and
// fail validation through the target schema (with proper error messages)
// rather than at the source-struct layer where the error is less actionable.
const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformEffect({
      decode: (raw) => {
        // Resolve the routing key: prefer an explicit `instanceId`; fall
        // back to promoting the legacy `provider` slug (the canonical
        // `defaultInstanceIdForDriver` mapping) so persisted rollout-era
        // payloads decode without data loss. The target schema brands the
        // string as `ProviderInstanceId`.
        const instanceIdSource =
          raw.instanceId !== undefined
            ? raw.instanceId
            : typeof raw.provider === "string"
              ? raw.provider
              : undefined;
        const base: Record<string, unknown> = {
          instanceId: instanceIdSource,
          model: raw.model,
        };
        if (raw.options !== undefined) base.options = raw.options;
        return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
      },
      encode: (value) => {
        const base: Record<string, unknown> = {
          model: value.model,
          instanceId: value.instanceId,
        };
        if (value.options !== undefined) base.options = value.options;
        return Effect.succeed(base as typeof ModelSelectionSource.Encoded);
      },
    }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
export const ProviderInteractionMode = Schema.Literals(["default", "plan"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";
export const ProviderRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;
export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;
export const ProviderApprovalOption = Schema.Struct({
  decision: ProviderApprovalDecision,
  label: TrimmedNonEmptyString,
  /** Provider-supplied caution shown next to the option, such as a prompt injection warning. */
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderApprovalOption = typeof ProviderApprovalOption.Type;
export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

export const PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000;
export const PROVIDER_SEND_TURN_MAX_ATTACHMENTS = 8;
export const PROVIDER_SEND_TURN_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const PROVIDER_SEND_TURN_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
const PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPE_SET = new Set<string>(
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
);

/** Whether a pasted or picked image mime type can be sent on a provider turn. */
export function isProviderSendTurnSupportedImageMimeType(mimeType: string): boolean {
  return PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPE_SET.has(mimeType.toLowerCase());
}
const PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS = 14_000_000;
const CHAT_ATTACHMENT_ID_MAX_CHARS = 128;
// Correlation id is command id by design in this model.
export const CorrelationId = CommandId;
export type CorrelationId = typeof CorrelationId.Type;

const ChatAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_ATTACHMENT_ID_MAX_CHARS),
  Schema.isPattern(/^[a-z0-9_-]+$/i),
);
export type ChatAttachmentId = typeof ChatAttachmentId.Type;

export const SNAP_SHOT_ACCESSIBLE_TEXT_MAX_CHARS = 32_000;
export const SNAP_SHOT_ACCESSIBILITY_MAX_NODES = 10_000;
export const SNAP_SHOT_ACCESSIBILITY_MAX_SERIALIZED_CHARS = 32_000;

const SnapShotAccessibilityBounds = Schema.Struct({
  x: NonNegativeInt,
  y: NonNegativeInt,
  width: PositiveInt,
  height: PositiveInt,
});

const SnapShotAccessibilityState = Schema.Struct({
  active: Schema.optional(Schema.Boolean),
  busy: Schema.optional(Schema.Boolean),
  checked: Schema.optional(Schema.Literals(["on", "off", "mixed"])),
  editable: Schema.optional(Schema.Boolean),
  enabled: Schema.optional(Schema.Boolean),
  expanded: Schema.optional(Schema.Boolean),
  focused: Schema.optional(Schema.Boolean),
  selected: Schema.optional(Schema.Boolean),
  visible: Schema.optional(Schema.Boolean),
});

export interface SnapShotAccessibilityNode {
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly description?: string;
  readonly bounds: typeof SnapShotAccessibilityBounds.Type | null;
  readonly state?: typeof SnapShotAccessibilityState.Type;
  readonly actions?: Array<string>;
  readonly children: Array<SnapShotAccessibilityNode>;
}

export const SnapShotAccessibilityNode: Schema.Codec<SnapShotAccessibilityNode> = Schema.Struct({
  role: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  value: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(8_000))),
  description: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  bounds: Schema.NullOr(SnapShotAccessibilityBounds),
  state: Schema.optionalKey(SnapShotAccessibilityState),
  actions: Schema.optionalKey(
    Schema.mutable(Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(100)))).check(
      Schema.isMaxLength(32),
    ),
  ),
  children: Schema.mutable(
    Schema.Array(
      Schema.suspend((): Schema.Codec<SnapShotAccessibilityNode> => SnapShotAccessibilityNode),
    ),
  ).check(Schema.isMaxLength(SNAP_SHOT_ACCESSIBILITY_MAX_NODES)),
});

const SnapShotAccessibilityWire = Schema.Union([
  Schema.Struct({
    format: Schema.Literal("flat-text"),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(SNAP_SHOT_ACCESSIBLE_TEXT_MAX_CHARS)),
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    format: Schema.Literal("element-tree"),
    coordinateSpace: Schema.Literal("captured-image"),
    imageSize: Schema.Struct({ width: PositiveInt, height: PositiveInt }),
    truncated: Schema.Boolean,
    root: SnapShotAccessibilityNode,
  }),
]);
export const SnapShotAccessibility = SnapShotAccessibilityWire.check(
  Schema.makeFilter((accessibility: typeof SnapShotAccessibilityWire.Type) => {
    if (accessibility.format === "flat-text") return undefined;
    let nodes = 0;
    const stack = [accessibility.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      nodes += 1;
      if (nodes > SNAP_SHOT_ACCESSIBILITY_MAX_NODES) {
        return `Accessibility trees must not exceed ${SNAP_SHOT_ACCESSIBILITY_MAX_NODES} nodes.`;
      }
      stack.push(...node.children);
    }
    return (
      JSON.stringify(accessibility).length <= SNAP_SHOT_ACCESSIBILITY_MAX_SERIALIZED_CHARS ||
      `Accessibility trees must not exceed ${SNAP_SHOT_ACCESSIBILITY_MAX_SERIALIZED_CHARS} serialized characters.`
    );
  }),
);
export type SnapShotAccessibility = typeof SnapShotAccessibility.Type;

export const SnapShotSource = Schema.Struct({
  kind: Schema.Literal("snap-shot"),
  capturedAt: IsoDateTime,
  appName: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  windowTitle: TrimmedString.check(Schema.isMaxLength(1_000)),
  accessibleText: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(SNAP_SHOT_ACCESSIBLE_TEXT_MAX_CHARS)),
  ),
  accessibility: Schema.optional(SnapShotAccessibility),
  appIdentifier: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(255))),
  appIconDataUrl: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.isMaxLength(100_000),
      Schema.isPattern(/^data:image\/png;base64,/i),
    ),
  ),
});
export type SnapShotSource = typeof SnapShotSource.Type;

export const ChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
  source: Schema.optional(SnapShotSource),
});
export type ChatImageAttachment = typeof ChatImageAttachment.Type;

export const PastedTextAttachmentSource = Schema.TaggedStruct("pasted-text", {});
export type PastedTextAttachmentSource = typeof PastedTextAttachmentSource.Type;

export const ChatFileAttachment = Schema.Struct({
  type: Schema.Literal("file"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_FILE_BYTES),
  ),
  /** Clipboard text folded by a client. Providers keep these path-only so the
      agent can inspect the file selectively instead of eagerly spending the
      same context the fold is intended to preserve. */
  source: Schema.optional(PastedTextAttachmentSource),
});
export type ChatFileAttachment = typeof ChatFileAttachment.Type;

/**
 * Catch-all for attachment types this build does not know. Attachments ride on
 * persisted events and thread streams, so a newer server or client must be able
 * to introduce a type without making older readers fail to decode the whole
 * message. Decoders keep the shared base fields; consumers skip these or render
 * them as unsupported. Mirrors how `OrchestrationThreadActivity` keeps `kind`
 * open. The known discriminators are excluded so a malformed image or file
 * attachment fails its own schema instead of sliding through here with its
 * size and mime constraints unchecked.
 */
export const ChatUnknownAttachment = Schema.Struct({
  type: TrimmedNonEmptyString.check(
    Schema.isMaxLength(50),
    Schema.isPattern(/^(?!(?:image|file)$)/),
  ),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt,
});
export type ChatUnknownAttachment = typeof ChatUnknownAttachment.Type;

const UploadChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  /** Client-side id, so context records can bind to the attachment before it has a server id. */
  id: Schema.optional(ChatAttachmentId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS),
  ),
  source: Schema.optional(SnapShotSource),
});
export type UploadChatImageAttachment = typeof UploadChatImageAttachment.Type;

export const ChatAttachment = Schema.Union([
  ChatImageAttachment,
  ChatFileAttachment,
  ChatUnknownAttachment,
]);
export type ChatAttachment = typeof ChatAttachment.Type;

export const UserInputAttachments = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Union([ChatImageAttachment, ChatFileAttachment])).pipe(
    Schema.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
);
export type UserInputAttachments = typeof UserInputAttachments.Type;

export const UserInputAttachmentAnswerPayload = Schema.Struct({
  requestId: ApprovalRequestId,
  questionTextById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  answers: ProviderUserInputAnswers,
  attachmentsByQuestionId: UserInputAttachments,
});
export type UserInputAttachmentAnswerPayload = typeof UserInputAttachmentAnswerPayload.Type;
const UploadChatAttachment = Schema.Union([UploadChatImageAttachment]);
export type UploadChatAttachment = typeof UploadChatAttachment.Type;

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  /**
   * For `runOnWorktreeCreate` scripts: when false, the agent's first turn waits
   * for the script to exit. Absent or true starts the agent right away and
   * lets the script finish in the background.
   */
  async: Schema.optional(Schema.Boolean),
  /**
   * URL to open in the in-app browser preview when this script runs (or
   * when the user explicitly requests a preview). Optional; only honored on
   * the desktop build.
   */
  previewUrl: Schema.optional(TrimmedNonEmptyString),
  /**
   * When true, automatically open the preview panel pointed at `previewUrl`
   * the moment this script starts. Ignored without `previewUrl` or on web.
   */
  autoOpenPreview: Schema.optional(Schema.Boolean),
});
export type ProjectScript = typeof ProjectScript.Type;

export const ProjectFaviconPath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(1024),
  Schema.isPattern(/\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i),
);
export type ProjectFaviconPath = typeof ProjectFaviconPath.Type;

export const ProjectIconColor = Schema.Literals([
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
]);
export type ProjectIconColor = typeof ProjectIconColor.Type;

const ProjectLucideIconName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);

const ProjectEmoji = TrimmedNonEmptyString.check(Schema.isMaxLength(32));

// Grapheme-count validation belongs to the server command boundary, not snapshot decoding.
export const ProjectMonogramText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u),
);

const ProjectLucideIcon = Schema.Struct({
  kind: Schema.Literal("lucide"),
  name: ProjectLucideIconName,
  color: ProjectIconColor,
});
const ProjectEmojiIcon = Schema.Struct({
  kind: Schema.Literal("emoji"),
  emoji: ProjectEmoji,
});
const ProjectMonogramIcon = Schema.Struct({
  kind: Schema.Literal("monogram"),
  text: ProjectMonogramText,
  color: ProjectIconColor,
});

// An uploaded image, downscaled by the client and stored inline so it travels with the project
// record to every client and environment. The cap keeps snapshots small; clients shrink to fit.
export const PROJECT_IMAGE_ICON_MAX_DATA_URL_LENGTH = 48_000;
export const ProjectImageDataUrl = Schema.String.check(
  Schema.isMaxLength(PROJECT_IMAGE_ICON_MAX_DATA_URL_LENGTH),
  Schema.isPattern(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/),
);
const ProjectImageIcon = Schema.Struct({
  kind: Schema.Literal("image"),
  dataUrl: ProjectImageDataUrl,
});
const ProjectIcon = Schema.Union([
  ProjectLucideIcon,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
  ProjectImageIcon,
]);
const ProjectLucideIconWire = Schema.Struct({
  ...ProjectLucideIcon.fields,
  monogramText: Schema.optional(ProjectMonogramText),
  monogram: Schema.optional(ProjectMonogramText),
  imageDataUrl: Schema.optional(ProjectImageDataUrl),
});

// Older peers only know lucide/emoji. Keep monograms out of their validated
// `monogram` field too: old grapheme counters can reject otherwise valid text.
// Images ride the same fallback in `imageDataUrl`, which older peers ignore.
export const ProjectIconOverride = Schema.Union([
  ProjectLucideIconWire,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
  ProjectImageIcon,
]).pipe(
  Schema.decodeTo(
    ProjectIcon,
    SchemaTransformation.transform({
      decode: (icon): typeof ProjectIcon.Type => {
        if (icon.kind !== "lucide") return icon;
        if (icon.imageDataUrl !== undefined) return { kind: "image", dataUrl: icon.imageDataUrl };
        const text = icon.monogramText ?? icon.monogram;
        return text === undefined
          ? { kind: "lucide", name: icon.name, color: icon.color }
          : { kind: "monogram", text, color: icon.color };
      },
      encode: (icon) =>
        icon.kind === "monogram"
          ? {
              kind: "lucide" as const,
              name: "folder-code",
              color: icon.color,
              monogramText: icon.text,
            }
          : icon.kind === "image"
            ? {
                kind: "lucide" as const,
                name: "folder-code",
                color: "gray" as const,
                imageDataUrl: icon.dataUrl,
              }
            : icon,
    }),
  ),
);
export type ProjectIconOverride = typeof ProjectIconOverride.Type;

// Fractional index key for the user-arranged order of Projects and Tasks folders. Same
// alphabet as thread order keys: a plain string comparison sorts, and a drag writes one key
// to one project on its own server. A trailing "a" is never generated (no room before it).
export const PROJECT_ORDER_KEY_MAX_LENGTH = 64;
export const ProjectOrderKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROJECT_ORDER_KEY_MAX_LENGTH),
  Schema.isPattern(/^[a-z]*[b-z]$/),
);
export type ProjectOrderKey = typeof ProjectOrderKey.Type;

// An open string lets older renderers retain a future glyph ID and show their
// deterministic fallback. On updates, omission preserves it and null clears it.
const OptionalProjectMark = Schema.optional(Schema.NullOr(Schema.String));

export const OrchestrationProject = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  // Per-project override for where new threads start. Null/absent means
  // "no override": clients fall back to t3.json, then the global setting.
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  // Opt-in because background sync performs network I/O and may move the checkout.
  // Optional on the wire so cached snapshots from older servers still decode.
  autoPull: Schema.optional(Schema.Boolean),
  // Optional on the wire so cached snapshots from older servers still decode.
  faviconPath: Schema.optional(Schema.NullOr(ProjectFaviconPath)),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  mark: OptionalProjectMark,
  // Optional on the wire so cached snapshots from older servers still decode. Null or absent
  // means "not arranged": clients place the project after arranged ones.
  orderKey: Schema.optional(Schema.NullOr(ProjectOrderKey)),
  assistant: Schema.optional(Schema.NullOr(ProjectAssistant)),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationProject = typeof OrchestrationProject.Type;

/** `reasoning` carries a provider's thinking trace: a reasoning summary, or
 *  the raw chain of thought when the model exposes one. It is a sibling of the
 *  assistant text it precedes, not a replacement for it. */
export const OrchestrationMessageRole = Schema.Literals([
  "user",
  "assistant",
  "system",
  "reasoning",
]);
export type OrchestrationMessageRole = typeof OrchestrationMessageRole.Type;

export const ManagerBacklogRequirements = Schema.Struct({
  dependsOn: Schema.Array(TrimmedNonEmptyString),
  capabilities: Schema.Array(Schema.Literals(["linux", "darwin", "win32", "arm64", "x64"])),
  exclusiveWriter: Schema.optionalKey(TrimmedNonEmptyString),
  nextPhase: AgentWorkloadEstimate,
});

/** Another thread or subagent sent this user-role message. The model still
 *  sees it as a user prompt; the UI renders it as a tool row. */
// Descriptive references only. Only the administrative approval path issues grants.
export const AssignmentContext = Schema.Struct({
  criteria: Schema.Array(TrimmedNonEmptyString),
  dependencies: Schema.Array(TrimmedNonEmptyString),
  approvalRefs: Schema.Array(TrimmedNonEmptyString),
  nextAction: TrimmedNonEmptyString,
});
export type AssignmentContext = typeof AssignmentContext.Type;

const ClientAgentMessageSource = Schema.Struct({
  kind: Schema.Literal("agent"),
  threadId: Schema.optional(ThreadId),
  threadTitle: Schema.optional(TrimmedNonEmptyString),
  /** Original worker of a coordinator request delegated to its manager. */
  handoffWorkerId: Schema.optionalKey(ThreadId),
  /** Senders in this causal reply chain, ending with threadId. Absent on independent work. */
  replyPath: Schema.optionalKey(Schema.Array(ThreadId)),
  /** Binding for a fresh checkpoint read after delivery, never proof of an edit. */
  linkedResult: Schema.optionalKey(
    Schema.Struct({
      machineId: TrimmedNonEmptyString,
      projectId: ProjectId,
      /** Legacy results omit this timestamp and cannot authorize a revision. */
      peerCreatedAt: Schema.optionalKey(
        IsoDateTime.check(
          Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/),
          Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
        ),
      ),
      requestId: MessageId,
      turnId: TurnId,
      recipient: ThreadId,
    }),
  ),
  /** The visible result ends with a question snapshot. Refresh it before sending to a provider. */
  linkedQuestions: Schema.optionalKey(
    Schema.Struct({
      workerCreatedAt: IsoDateTime,
      creator: ThreadId,
      resultLength: PositiveInt,
    }),
  ),
  /** A worker can clarify an authorized revision without losing its ancestors. */
  revisionOf: Schema.optionalKey(TurnId),
  /** A peer question about this specific live assignment, never a new assignment. */
  clarificationOf: Schema.optionalKey(MessageId),
  /** A linked clarification may only steer the exact turn that asked it. */
  answerTurnId: Schema.optionalKey(TurnId),
  /** The thread this request's result goes to. Absent: nothing is sent back. */
  replyTo: Schema.optional(ThreadId),
  placementHome: Schema.optionalKey(
    Schema.Struct({ machineId: TrimmedNonEmptyString, projectId: ProjectId }),
  ),
  /**
   * On a placed agent's first message: its home's Project context (shared
   * instructions, memory, Memory Ledger index), rendered there, since the
   * machine it runs on has only a bare checkout. Older servers ignore it.
   */
  placementContext: Schema.optionalKey(Schema.String),
  /** The Project schedule that sent this prompt; `threadTitle` is its name. */
  scheduleId: Schema.optional(TrimmedNonEmptyString),
  backlog: Schema.optionalKey(ManagerBacklogRequirements),
  requiredModel: Schema.optionalKey(TrimmedNonEmptyString),
  assignmentContext: Schema.optionalKey(AssignmentContext),
  assignmentVersion: Schema.optionalKey(PositiveInt),
  assignmentFollowUp: Schema.optionalKey(Schema.Literal(true)),
});
export const OrchestrationAgentMessageSource = Schema.Struct({
  ...ClientAgentMessageSource.fields,
  /** Only server deliveries can mark a coordinator request as routine activity. */
  quietOrigin: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Control Plane's own prompt, set only by the server. The provider receives
   * it, but no client shows it, counts it or restores it. Only the reply shows.
   */
  hidden: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestrationAgentMessageSource = typeof OrchestrationAgentMessageSource.Type;

export const OrchestrationMessageSource = Schema.Union([
  OrchestrationAgentMessageSource,
  OrchestrationRemoteUserMessageSource,
]);
export type OrchestrationMessageSource = typeof OrchestrationMessageSource.Type;

export const OrchestrationMessage = Schema.Struct({
  quietEvidence: Schema.optionalKey(QuietEvidence),
  quiet: Schema.optionalKey(Schema.Boolean),
  id: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  context: Schema.optional(OrchestrationMessageContext),
  source: Schema.optional(OrchestrationMessageSource),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationMessage = typeof OrchestrationMessage.Type;

const OPAQUE_THREAD_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** True for UUID-shaped ids and long hex blobs. Thread titles must never
 *  fall through to these in the UI. */
export function isOpaqueThreadId(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && (OPAQUE_THREAD_ID.test(trimmed) || /^[0-9a-f]{16,}$/i.test(trimmed));
}

export function agentMessageDisplayName(source: OrchestrationMessageSource | undefined): string {
  const title = source?.kind === "agent" ? source.threadTitle?.trim() : undefined;
  if (title && !isOpaqueThreadId(title)) return title;
  return "agent";
}

export function agentMessageToolLabel(
  source: OrchestrationMessageSource | undefined,
  status?: string,
): string {
  const title = source?.kind === "agent" ? source.threadTitle?.trim() : undefined;
  // Icons board: "Messaged Site". An unnamed peer reads "an agent", never its id.
  const name = title && !isOpaqueThreadId(title) ? title : "an agent";
  return status === "inProgress" ? `Messaging ${name}` : `Messaged ${name}`;
}

/** A server prompt no client shows anywhere: chat, queue, history or counts. */
export function isHiddenMessage(message: {
  readonly source?: { readonly kind?: string; readonly hidden?: boolean } | undefined;
}): boolean {
  return message.source?.kind === "agent" && message.source.hidden === true;
}

export function isAgentOriginatedUserMessage(message: {
  readonly role: string;
  readonly source?: { readonly kind?: string } | undefined;
}): boolean {
  return message.role === "user" && message.source?.kind === "agent";
}

const AGENT_THREAD_NAME_KEYS = [
  "threadTitle",
  "threadName",
  "title",
  "name",
  "label",
  "thread_title",
  "thread_name",
] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Prefer a human thread title from tool args. Never returns a thread id. */
export function agentThreadNameFromUnknown(value: unknown): string | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const nested =
    asRecord(record.arguments) ?? asRecord(record.input) ?? asRecord(record.rawInput) ?? record;
  for (const key of AGENT_THREAD_NAME_KEYS) {
    const candidate = nested[key];
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed && !isOpaqueThreadId(trimmed)) return trimmed;
  }
  return undefined;
}

export const OrchestrationProposedPlanId = TrimmedNonEmptyString;
export type OrchestrationProposedPlanId = typeof OrchestrationProposedPlanId.Type;

export const OrchestrationProposedPlan = Schema.Struct({
  id: OrchestrationProposedPlanId,
  turnId: Schema.NullOr(TurnId),
  planMarkdown: TrimmedNonEmptyString,
  implementedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  implementationThreadId: Schema.NullOr(ThreadId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProposedPlan = typeof OrchestrationProposedPlan.Type;

const SourceProposedPlanReference = Schema.Struct({
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
});

export const OrchestrationSessionStatus = Schema.Literals([
  "idle",
  "starting",
  "running",
  "ready",
  "interrupted",
  "stopped",
  "error",
]);
export type OrchestrationSessionStatus = typeof OrchestrationSessionStatus.Type;

export const OrchestrationSession = Schema.Struct({
  threadId: ThreadId,
  status: OrchestrationSessionStatus,
  providerName: Schema.NullOr(TrimmedNonEmptyString),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  activeTurnId: Schema.NullOr(TurnId),
  lastError: Schema.NullOr(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
});
export type OrchestrationSession = typeof OrchestrationSession.Type;

export const OrchestrationCheckpointFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationCheckpointFile = typeof OrchestrationCheckpointFile.Type;

export const OrchestrationCheckpointStatus = Schema.Literals(["ready", "missing", "error"]);
export type OrchestrationCheckpointStatus = typeof OrchestrationCheckpointStatus.Type;

export const OrchestrationCheckpointSummary = Schema.Struct({
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type OrchestrationCheckpointSummary = typeof OrchestrationCheckpointSummary.Type;

export const OrchestrationThreadActivityTone = Schema.Literals([
  "info",
  "tool",
  "approval",
  "error",
]);
export type OrchestrationThreadActivityTone = typeof OrchestrationThreadActivityTone.Type;

export const OrchestrationThreadActivity = Schema.Struct({
  id: EventId,
  tone: OrchestrationThreadActivityTone,
  kind: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  payload: Schema.Unknown,
  turnId: Schema.NullOr(TurnId),
  sequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});
export type OrchestrationThreadActivity = typeof OrchestrationThreadActivity.Type;

const OrchestrationLatestTurnState = Schema.Literals([
  "running",
  "interrupted",
  "completed",
  "error",
]);
export type OrchestrationLatestTurnState = typeof OrchestrationLatestTurnState.Type;

export const OrchestrationLatestTurn = Schema.Struct({
  quiet: Schema.optionalKey(Schema.Boolean),
  turnId: TurnId,
  state: OrchestrationLatestTurnState,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  /** Set when this turn's starting message was a request from a manager. */
  replyTo: Schema.optional(ThreadId),
});
export type OrchestrationLatestTurn = typeof OrchestrationLatestTurn.Type;

// Version changes even when a manual rename keeps the same text.
export const ThreadTitleState = Schema.Struct({
  source: Schema.Literals(["manual", "generated"]),
  version: CommandId,
  needsRefinement: Schema.Boolean,
});
export type ThreadTitleState = typeof ThreadTitleState.Type;

export const ThreadTitleRegeneration = Schema.Struct({
  requestId: CommandId,
  startedAt: IsoDateTime,
});
export type ThreadTitleRegeneration = typeof ThreadTitleRegeneration.Type;

/**
 * Legacy single-PR link. Still emitted as the thread's derived current pull
 * request (see `@cp/shared/threadPullRequests`) so clients from before
 * `pullRequests` keep working independently of their release schedule.
 */
export const ThreadLinkedPullRequest = Schema.Struct({
  projectId: ProjectId,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
});
export type ThreadLinkedPullRequest = typeof ThreadLinkedPullRequest.Type;

/** Who created a thread ↔ pull request link. `stack-dismissed` is a tombstone
 * for a native-stack member the user unlinked, so the sync reactor does not
 * re-add it; clients hide it. */
export const ThreadPullRequestLinkSource = Schema.Literals([
  "manual",
  "created",
  "agent",
  "stack",
  "stack-dismissed",
]);
export type ThreadPullRequestLinkSource = typeof ThreadPullRequestLinkSource.Type;

/**
 * Host state persisted on a link by the sync reactor; null until first sync. The overview
 * fields are optional: a host whose cheap read lacks them leaves them out, and snapshots
 * written before they existed still decode.
 */
export const ThreadPullRequestSnapshot = Schema.Struct({
  state: PullRequestState,
  title: TrimmedNonEmptyString,
  headBranch: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  isDraft: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
  syncedAt: IsoDateTime,
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(PullRequestActor)),
  additions: Schema.optional(NonNegativeInt),
  deletions: Schema.optional(NonNegativeInt),
  changedFiles: Schema.optional(NonNegativeInt),
  reviewDecision: Schema.optional(Schema.NullOr(PullRequestReviewDecision)),
  checksState: Schema.optional(Schema.NullOr(PullRequestChecksState)),
  mergeability: Schema.optional(PullRequestMergeability),
});
export type ThreadPullRequestSnapshot = typeof ThreadPullRequestSnapshot.Type;

export const ThreadPullRequestStackLayer = Schema.Struct({
  number: PositiveInt,
  headBranch: TrimmedNonEmptyString,
  state: PullRequestState,
});
export type ThreadPullRequestStackLayer = typeof ThreadPullRequestStackLayer.Type;

/** A host-native stack the pull request belongs to. Layers run bottom to top. */
export const ThreadPullRequestStack = Schema.Struct({
  kind: Schema.Literal("native"),
  id: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  base: TrimmedNonEmptyString,
  layers: Schema.Array(ThreadPullRequestStackLayer),
});
export type ThreadPullRequestStack = typeof ThreadPullRequestStack.Type;

/** Identity of a pull request as a thread link sees it: host-level, so the
 * same PR linked from two projects (or two environments) compares equal. */
export const ThreadPullRequestKey = Schema.Struct({
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
});
export type ThreadPullRequestKey = typeof ThreadPullRequestKey.Type;

export const ThreadPullRequestLink = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  source: ThreadPullRequestLinkSource,
  linkedAt: IsoDateTime,
  snapshot: Schema.NullOr(ThreadPullRequestSnapshot),
  stack: Schema.NullOr(ThreadPullRequestStack),
});
export type ThreadPullRequestLink = typeof ThreadPullRequestLink.Type;

export const OrchestrationThread = Schema.Struct({
  quietThread: Schema.optionalKey(QuietThreadState),
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  // Optional so payloads from pre-link servers still decode.
  pullRequests: Schema.Array(ThreadPullRequestLink).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  settledAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  // When the thread last re-entered the active list (any thread.unsettled).
  // Anchors the active-list sort so an unsettled thread surfaces at the top
  // instead of sinking back to its creation-order slot. Cleared on settle.
  // Optional so payloads from pre-stamp servers still decode.
  unsettledAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  // Snooze is an overlay on the active lifecycle, not a fourth destination:
  // a snoozed thread stays "active" in the model and is only suppressed from
  // the inbox until snoozedUntil passes (or the thread raises its hand).
  // Optional so payloads from pre-snooze servers still decode.
  snoozedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  snoozedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  // Active pinned threads render in the pinned block. Settled and snoozed
  // threads remain in their respective shelves even when pinned.
  // Optional so payloads from pre-pinning servers still decode.
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  // Fractional index for user-arranged pinned order. Keyed threads sort by
  // string comparison ahead of keyless ones (which keep creation order), so
  // servers never need each other's threads to agree on the merged list.
  // Optional so payloads from pre-reorder servers still decode.
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  // Manual Active placement. Keyless threads retain their creation/re-entry
  // order above the arranged run. Settling clears this slot.
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  // Pending-only state. Optional so older servers remain compatible.
  titleRegeneration: Schema.optional(Schema.NullOr(ThreadTitleRegeneration)),
  titleState: Schema.optional(Schema.NullOr(ThreadTitleState)),
  deletedAt: Schema.NullOr(IsoDateTime),
  messages: Schema.Array(OrchestrationMessage),
  proposedPlans: Schema.Array(OrchestrationProposedPlan).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  activities: Schema.Array(OrchestrationThreadActivity),
  checkpoints: Schema.Array(OrchestrationCheckpointSummary),
  session: Schema.NullOr(OrchestrationSession),
});
export type OrchestrationThread = typeof OrchestrationThread.Type;

export const OrchestrationReadModel = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProject),
  threads: Schema.Array(OrchestrationThread),
  // Optional so read models from older servers and test fixtures still decode.
  tasks: Schema.optional(Schema.Array(Task)),
  taskIntents: Schema.optional(Schema.Array(TaskIntent)),
  updatedAt: IsoDateTime,
});
export type OrchestrationReadModel = typeof OrchestrationReadModel.Type;

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  autoPull: Schema.optional(Schema.Boolean),
  // Optional on the wire so cached snapshots from older servers still decode.
  faviconPath: Schema.optional(Schema.NullOr(ProjectFaviconPath)),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  mark: OptionalProjectMark,
  // Optional on the wire so cached snapshots from older servers still decode. Null or absent
  // means "not arranged": clients place the project after arranged ones.
  orderKey: Schema.optional(Schema.NullOr(ProjectOrderKey)),
  assistant: Schema.optional(Schema.NullOr(ProjectAssistant)),
  remoteAgents: Schema.optionalKey(Schema.Array(StatusRemoteAgent)),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;

export const NOTICE_EXCERPT_MAX_LENGTH = 300;
const ThreadNoticePreview = Schema.Struct({
  turnId: TurnId,
  kind: Schema.Literals(["completion", "input", "approval"]),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(NOTICE_EXCERPT_MAX_LENGTH)),
});

export const OrchestrationThreadShell = Schema.Struct({
  quietThread: Schema.optionalKey(QuietThreadState),
  noticePreview: Schema.optional(ThreadNoticePreview),
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.Array(ThreadPullRequestLink).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  settledAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  // See OrchestrationThread.unsettledAt: last re-entry into the active list.
  unsettledAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  snoozedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  snoozedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * The manager thread that created this agent, from thread.created. Clients
   * nest agents under it. Optional so old servers and clients interop.
   */
  createdByThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  pinOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  titleRegeneration: Schema.optional(Schema.NullOr(ThreadTitleRegeneration)),
  titleState: Schema.optional(Schema.NullOr(ThreadTitleState)),
  session: Schema.NullOr(OrchestrationSession),
  /**
   * "requested" once a Stop or interrupt is recorded after the latest turn start,
   * even before the session shows it. "idle" when the session is not running and
   * no one asked it to stop: it finished, sleeps, or its provider went down.
   * Derived on read. Absent while it runs, when nothing recorded proves the
   * reason, and from servers before 0.0.142: never assume sleep.
   */
  sessionStop: Schema.optional(Schema.Literals(["idle", "requested"])),
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasPendingApprovals: Schema.Boolean,
  hasPendingUserInput: Schema.Boolean,
  hasActionableProposedPlan: Schema.Boolean,
  /**
   * Native background work alive after the turn settles: "working" while
   * subagents/workflows run, "monitoring" when watch loops are the only
   * live work. Optional so old servers/clients interop; absent = none.
   */
  backgroundLiveness: Schema.optional(Schema.NullOr(Schema.Literals(["working", "monitoring"]))),
  /**
   * Current plan step while a turn runs, for the Working indicators
   * (sidebar row, in-chat working line). Cleared when the turn settles —
   * never persists as stale UI. Optional so old servers/clients interop.
   */
  planProgress: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        step: TrimmedNonEmptyString,
        completedSteps: NonNegativeInt,
        totalSteps: NonNegativeInt,
      }),
    ),
  ),
  /**
   * The last thing a running agent finished saying, in plain words. Only in the
   * snapshot a linked machine polls, never in client updates. Absent from
   * servers before 0.0.144. One that can't be read is left out, so it never
   * costs the rest of the snapshot.
   */
  agentNote: Schema.optional(
    Schema.Struct({ text: Schema.String, at: IsoDateTime }).pipe(
      Schema.catchDecoding(() => Effect.succeed(Option.none())),
    ),
  ),
});
export type OrchestrationThreadShell = typeof OrchestrationThreadShell.Type;

export const OrchestrationShellSnapshot = Schema.Struct({
  projectPeerMessageLimits: Schema.optionalKey(Schema.Boolean),
  projectRequiredModel: Schema.optionalKey(Schema.Boolean),
  /** Servers advertising custom limits without this field accept at most 100 total. */
  projectPeerMessageMaxTotal: Schema.optionalKey(PositiveInt),
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProjectShell),
  threads: Schema.Array(OrchestrationThreadShell),
  // Optional so cached snapshots from older servers still decode.
  tasks: Schema.optional(Schema.Array(Task)),
  taskIntents: Schema.optional(Schema.Array(TaskIntent)),
  updatedAt: IsoDateTime,
});
export type OrchestrationShellSnapshot = typeof OrchestrationShellSnapshot.Type;

export const OrchestrationShellStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("project-status-changed"),
    sequence: NonNegativeInt,
    // Last delivered shell cursor. Coalescing legitimately skips event numbers.
    baseSequence: NonNegativeInt,
    projectId: ProjectId,
    rows: Schema.Array(Schema.Struct({ index: NonNegativeInt, status: ProjectStatus })),
    removed: Schema.Array(ProjectStatusId),
    removedStatusVersion: Schema.optionalKey(IsoDateTime),
    count: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("project-upserted"),
    sequence: NonNegativeInt,
    project: OrchestrationProjectShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("project-removed"),
    sequence: NonNegativeInt,
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-upserted"),
    sequence: NonNegativeInt,
    thread: OrchestrationThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-removed"),
    sequence: NonNegativeInt,
    threadId: ThreadId,
  }),
  Schema.Struct({
    kind: Schema.Literal("task-upserted"),
    sequence: NonNegativeInt,
    task: Task,
  }),
  Schema.Struct({
    kind: Schema.Literal("task-removed"),
    sequence: NonNegativeInt,
    taskId: TaskId,
  }),
  Schema.Struct({
    kind: Schema.Literal("task-intent-upserted"),
    sequence: NonNegativeInt,
    intent: TaskIntent,
  }),
  Schema.Struct({
    kind: Schema.Literal("task-intent-removed"),
    sequence: NonNegativeInt,
    horizon: TaskHorizon,
    startsOn: TaskLocalDate,
  }),
]);
export type OrchestrationShellStreamEvent = typeof OrchestrationShellStreamEvent.Type;

export const OrchestrationShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationShellSnapshot,
  }),
  OrchestrationShellStreamEvent,
]);
export type OrchestrationShellStreamItem = typeof OrchestrationShellStreamItem.Type;

export const OrchestrationSubscribeShellInput = Schema.Struct({
  /**
   * When provided, the server skips the initial full shell snapshot and instead
   * replays shell events after this sequence before streaming live events.
   * Clients that already hold a cached (or HTTP-loaded) shell snapshot pass its
   * sequence here so the subscription resumes without re-sending the entire
   * projects/threads list (overlapping events are deduped by sequence on the
   * client).
   */
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /**
   * Requests an explicit marker after the subscription has emitted its initial
   * snapshot or catch-up replay and before it begins emitting live events.
   */
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  statusDeltas: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSubscribeShellInput = typeof OrchestrationSubscribeShellInput.Type;

export const OrchestrationSubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** Opt in to reasoning roles; older clients receive system messages instead. */
  reasoningMessages: Schema.optionalKey(Schema.Boolean),
  /**
   * When provided, the server skips the initial snapshot frame and instead
   * replays events after this sequence before streaming live events. Clients
   * that load the snapshot over HTTP pass the snapshot's sequence here so the
   * live subscription resumes without a gap (overlapping events are deduped by
   * sequence on the client).
   */
  afterSequence: Schema.optionalKey(NonNegativeInt),
  /**
   * Requests an explicit marker after the subscription has emitted its initial
   * snapshot or catch-up replay and before it begins emitting live events.
   */
  requestCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /**
   * When provided, the fallback snapshot frame (sent when `afterSequence` is
   * missing or the catch-up gap is too large) is windowed to the last
   * `turnLimit` user-anchored turns and carries `page` metadata. Absent means
   * the fallback snapshot is the full thread, preserving pre-pagination client
   * behavior. Live events are unaffected either way.
   */
  turnLimit: Schema.optionalKey(PositiveInt),
});
export type OrchestrationSubscribeThreadInput = typeof OrchestrationSubscribeThreadInput.Type;

/**
 * Bounds a thread detail read to a window of recent turns. `turnLimit` counts
 * turns with a user pending message (subagent/fan-out turns between them ride
 * along), so the window always contains the last N user prompts. `beforeCursor`
 * requests the disjoint page of older turns strictly before a previously
 * returned cursor. Requests without a window get the full thread; pagination is
 * strictly opt-in so older clients keep today's behavior on both HTTP and the
 * WebSocket fallback snapshot.
 */
export const OrchestrationThreadDetailWindow = Schema.Struct({
  decisionRequest: Schema.optionalKey(TrimmedNonEmptyString),
  /** Also answer for an archived thread. Older servers report it as not found. */
  includeArchived: Schema.optionalKey(Schema.Boolean),
  agentTurns: Schema.optionalKey(Schema.Boolean),
  turnLimit: Schema.optionalKey(PositiveInt),
  beforeCursor: Schema.optionalKey(TrimmedNonEmptyString),
});
export type OrchestrationThreadDetailWindow = typeof OrchestrationThreadDetailWindow.Type;

/**
 * Page metadata for a windowed thread detail read. `beforeCursor` is opaque and
 * exclusive: passing it back returns the adjacent disjoint slice of older
 * turns. `null` means the thread is fully loaded below this page. The
 * `snapshotSequence` mirrors the top-level snapshot sequence so history pages
 * can be sequence-checked against live state before merging.
 */
export const OrchestrationThreadDetailPage = Schema.Struct({
  uncommittedDecision: Schema.optionalKey(TrimmedNonEmptyString),
  /** Opt-in linked delivery evidence for agent requests visible on this page. */
  agentTurns: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        requestId: MessageId,
        turnId: TurnId,
        state: OrchestrationLatestTurnState,
        resumedTurnId: Schema.optionalKey(TurnId),
        verifiedEdit: Schema.optionalKey(Schema.Literal(true)),
        /** Older peers strip unknown command fields, so require explicit support. */
        guardedAnswer: Schema.optionalKey(Schema.Literal(true)),
      }),
    ),
  ),
  beforeCursor: Schema.NullOr(TrimmedNonEmptyString),
  hasMore: Schema.Boolean,
  snapshotSequence: NonNegativeInt,
  /**
   * Highest event sequence applied to THIS thread at page read time. The
   * global `snapshotSequence` advances with every thread's events, so a
   * client cannot wait for it via its per-thread subscription; this
   * thread-scoped watermark is reachable. A client merging an older page
   * must first have applied live events up to it — otherwise a streaming
   * turn outside the loaded window could have deltas replayed on top of
   * page content that already includes them, duplicating text.
   */
  threadSequence: Schema.optionalKey(NonNegativeInt),
});
export type OrchestrationThreadDetailPage = typeof OrchestrationThreadDetailPage.Type;

export const OrchestrationThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  thread: OrchestrationThread,
  // Present only on windowed responses. Absent on full snapshots (and from
  // pre-pagination servers), which clients treat as fully loaded.
  page: Schema.optional(OrchestrationThreadDetailPage),
});
export type OrchestrationThreadDetailSnapshot = typeof OrchestrationThreadDetailSnapshot.Type;

export const ProjectCreateCommand = Schema.Struct({
  type: Schema.Literal("project.create"),
  commandId: CommandId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  mark: OptionalProjectMark,
  // Retained for older clients that sent an automatic create-time seed. The
  // server ignores it; explicit project defaults use project.meta.update.
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  createdAt: IsoDateTime,
});

const ProjectMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("project.meta.update"),
  commandId: CommandId,
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  // Absent = leave unchanged; null = clear the override.
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  autoPull: Schema.optional(Schema.Boolean),
  faviconPath: Schema.optional(Schema.NullOr(ProjectFaviconPath)),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  mark: OptionalProjectMark,
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  // Absent = leave unchanged; null = clear the marker (back to a workspace).
  assistant: Schema.optional(Schema.NullOr(ProjectAssistantPatch)),
});

const ProjectReorderCommand = Schema.Struct({
  type: Schema.Literal("project.reorder"),
  commandId: CommandId,
  projectId: ProjectId,
  orderKey: ProjectOrderKey,
  // Seeding from a client's saved local order must not overwrite an arrangement another client
  // already published: the server ignores the write when the project already has a key.
  ifKeyless: Schema.optional(Schema.Literal(true)),
});

const ProjectDeleteCommand = Schema.Struct({
  type: Schema.Literal("project.delete"),
  commandId: CommandId,
  projectId: ProjectId,
  force: Schema.optional(Schema.Boolean),
});

export const HANDOFF_TRANSCRIPT_MAX_CHARS = 24_000;

const ThreadCreateCommand = Schema.Struct({
  replaceHolds: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        waitId: TrimmedNonEmptyString,
        key: TrimmedNonEmptyString,
      }),
    ),
  ),
  handoffHold: Schema.optionalKey(
    Schema.Struct({
      transcript: Schema.optionalKey(
        Schema.String.check(Schema.isMaxLength(HANDOFF_TRANSCRIPT_MAX_CHARS)),
      ),
      waitId: TrimmedNonEmptyString,
      releaseHash: TrimmedNonEmptyString,
      replacementHash: Schema.optionalKey(TrimmedNonEmptyString),
      machineId: TrimmedNonEmptyString,
      projectId: ProjectId,
    }),
  ),
  type: Schema.Literal("thread.create"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  historyImport: Schema.optional(Schema.Literal(true)),
  /** The manager that started this agent. Kept on the thread.created event only. */
  createdByThreadId: Schema.optional(ThreadId),
});

const ThreadDeleteCommand = Schema.Struct({
  type: Schema.Literal("thread.delete"),
  commandId: CommandId,
  threadId: ThreadId,
});

// A lifecycle command may only narrow its target. The destination checks
// these preconditions against the serialized command model before committing.
const AgentLifecycleGuard = Schema.optionalKey(
  Schema.Struct({
    projectId: ProjectId,
    createdAt: IsoDateTime,
    oneOffOnly: Schema.Boolean,
    localCaller: Schema.optionalKey(Schema.Struct({ id: ThreadId, createdAt: IsoDateTime })),
  }),
);

export function quietRetryCommand(threadId: ThreadId, messageId: MessageId, createdAt: string) {
  return {
    type: "thread.quiet.retry" as const,
    threadId,
    messageId,
    createdAt,
    commandId: CommandId.make("quiet-retry:" + JSON.stringify([threadId, messageId])),
  };
}

const QuietRetryCommand = Schema.Struct({
  type: Schema.Literal("thread.quiet.retry"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

const QuietReadCommand = Schema.Struct({
  type: Schema.Literal("thread.quiet.read"),
  commandId: CommandId,
  threadId: ThreadId,
  revision: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadArchiveCommand = Schema.Struct({
  /** Verify an earlier linked archive without issuing a new archive. */
  archiveReceiptOnly: Schema.optionalKey(Schema.Literal(true)),
  agentLifecycle: AgentLifecycleGuard,
  handoff: Schema.optional(
    Schema.Struct({
      waitId: TrimmedNonEmptyString,
      expectedUpdatedAt: IsoDateTime,
      releaseHash: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
  type: Schema.Literal("thread.archive"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadUnarchiveCommand = Schema.Struct({
  handoffRelease: Schema.optionalKey(
    Schema.Struct({
      waitId: TrimmedNonEmptyString,
      key: TrimmedNonEmptyString,
      role: Schema.Literals(["source", "destination"]),
    }),
  ),
  type: Schema.Literal("thread.unarchive"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadSettleCommand = Schema.Struct({
  agentLifecycle: AgentLifecycleGuard,
  type: Schema.Literal("thread.settle"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadAutoSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.auto-settle"),
  commandId: CommandId,
  threadId: ThreadId,
  snapshotSequence: NonNegativeInt,
  settledAt: IsoDateTime,
});

const ThreadUnsettleCommand = Schema.Struct({
  type: Schema.Literal("thread.unsettle"),
  commandId: CommandId,
  threadId: ThreadId,
  // Commands only carry "user": activity un-settles are decided server-side
  // (the decider emits thread.unsettled(reason: "activity") events directly,
  // never through this command), so a client cannot forge the neutral reset.
  reason: Schema.Literal("user"),
});

const ThreadSnoozeCommand = Schema.Struct({
  type: Schema.Literal("thread.snooze"),
  commandId: CommandId,
  threadId: ThreadId,
  // The wake time. Event-based wake conditions (PR merged, review posted)
  // will arrive as an optional condition field alongside this; time-based
  // snooze is just the first kind of condition.
  snoozedUntil: IsoDateTime,
});

const ThreadUnsnoozeCommand = Schema.Struct({
  type: Schema.Literal("thread.unsnooze"),
  commandId: CommandId,
  threadId: ThreadId,
  // Commands only carry "user": activity wakes are decided server-side (the
  // decider emits thread.unsnoozed(reason: "activity") directly), and timer
  // wakes need no event at all — clients derive visibility from snoozedUntil,
  // so a passed wake time simply stops classifying as snoozed.
  reason: Schema.Literal("user"),
});

const ThreadPinCommand = Schema.Struct({
  type: Schema.Literal("thread.pin"),
  commandId: CommandId,
  threadId: ThreadId,
  // Initial slot in the user-arranged pinned order (see ThreadPinReorderCommand).
  // Optional: clients on pre-reorder servers omit it, and the pinned block
  // falls back to creation order for keyless threads.
  orderKey: Schema.optional(TrimmedNonEmptyString),
});

const ThreadUnpinCommand = Schema.Struct({
  type: Schema.Literal("thread.unpin"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadPinReorderCommand = Schema.Struct({
  type: Schema.Literal("thread.pin.reorder"),
  commandId: CommandId,
  threadId: ThreadId,
  // Fractional index key: pinned threads sort by plain string comparison of
  // these keys, so a drag writes one key to one thread — neighbors (possibly
  // on other servers) are never touched. Clients compute a key that sorts
  // between the dropped position's neighbors.
  orderKey: TrimmedNonEmptyString,
});

const ThreadActiveReorderCommand = Schema.Struct({
  type: Schema.Literal("thread.active.reorder"),
  commandId: CommandId,
  threadId: ThreadId,
  orderKey: TrimmedNonEmptyString,
});

const ThreadMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.meta.update"),
  commandId: CommandId,
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  regenerateTitle: Schema.optional(Schema.Literal(true)),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  expectedBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
}).check(
  Schema.makeFilter(
    (input) =>
      !(input.title !== undefined && input.regenerateTitle === true) ||
      "title and regenerateTitle cannot be specified together",
  ),
);

const ThreadPullRequestLinkCommand = Schema.Struct({
  type: Schema.Literal("thread.pull-request.link"),
  commandId: CommandId,
  threadId: ThreadId,
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  source: ThreadPullRequestLinkSource,
});

const ThreadPullRequestUnlinkCommand = Schema.Struct({
  type: Schema.Literal("thread.pull-request.unlink"),
  commandId: CommandId,
  threadId: ThreadId,
  ...ThreadPullRequestKey.fields,
});

const ThreadRuntimeModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.runtime-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  createdAt: IsoDateTime,
});

const ThreadInteractionModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.interaction-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode,
  createdAt: IsoDateTime,
});

const ThreadTurnStartBootstrapCreateThread = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadTurnStartBootstrapPrepareWorktree = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  branch: Schema.optional(TrimmedNonEmptyString),
  startFromOrigin: Schema.optional(Schema.Boolean),
  requireWorktree: Schema.optional(Schema.Boolean),
});

const ThreadTurnStartBootstrap = Schema.Struct({
  createThread: Schema.optional(ThreadTurnStartBootstrapCreateThread),
  prepareWorktree: Schema.optional(ThreadTurnStartBootstrapPrepareWorktree),
  runSetupScript: Schema.optional(Schema.Boolean),
});

export type ThreadTurnStartBootstrap = typeof ThreadTurnStartBootstrap.Type;

export const ThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  quietRevision: Schema.optionalKey(NonNegativeInt),
  remotePeerLimits: Schema.optionalKey(PeerMessageLimits),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment),
    context: Schema.optional(OrchestrationMessageContext),
    source: Schema.optional(OrchestrationMessageSource),
  }),
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  bootstrap: Schema.optional(ThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

// An explicit administrative client decision. Never decoded from message text,
// tool arguments, history imports or ordinary server turn commands.
export const LinkedWorkerGrant = Schema.Struct({
  title: TrimmedNonEmptyString,
  alternateDestinationIds: Schema.Array(TrimmedNonEmptyString),
});
export const ManagerPhaseScope = Schema.Struct({
  version: PositiveInt,
  criteria: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
  nextAction: TrimmedNonEmptyString,
  requestedModel: Schema.optionalKey(TrimmedNonEmptyString),
});
export const ManagerPhaseReceipt = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  scopeVersion: PositiveInt,
  revision: NonNegativeInt,
  state: Schema.Literals(["accepted", "working", "blocked", "verified", "not-needed"]),
  evidence: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type ManagerPhaseReceipt = typeof ManagerPhaseReceipt.Type;

export const ManagerPhaseApproval = Schema.Struct({
  scope: Schema.optionalKey(ManagerPhaseScope),
  projectId: ProjectId,
  assignmentId: TrimmedNonEmptyString,
  phaseId: TrimmedNonEmptyString,
  managerId: ThreadId,
  destinationId: TrimmedNonEmptyString,
  action: TrimmedNonEmptyString,
  // Explicitly reserve a new linked one-off ID. Without alternates the destination stays pinned.
  linkedWorker: Schema.optionalKey(LinkedWorkerGrant),
  // Otherwise a local one-off already owned by this manager. A worker assignment
  // may be ready immediately. Only its declared prerequisites are required.
  nextWorkerId: Schema.optionalKey(ThreadId),
  results: Schema.Array(Schema.Struct({ workerId: ThreadId, requestId: MessageId })),
});
export type ManagerPhaseApproval = typeof ManagerPhaseApproval.Type;

export const ClientThreadTurnStartCommand = Schema.Struct({
  managerPhaseApproval: Schema.optionalKey(ManagerPhaseApproval),
  type: Schema.Literal("thread.turn.start"),
  quietRevision: Schema.optionalKey(NonNegativeInt),
  remotePeerLimits: Schema.optionalKey(PeerMessageLimits),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(Schema.Union([UploadChatAttachment, ChatAttachment])),
    context: Schema.optional(OrchestrationMessageContext),
    // Remote user provenance is minted only by the server after verifying the Assistant machine.
    source: Schema.optional(ClientAgentMessageSource),
  }),
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  bootstrap: Schema.optional(ThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

const ThreadTurnInterruptCommand = Schema.Struct({
  agentLifecycle: AgentLifecycleGuard,
  type: Schema.Literal("thread.turn.interrupt"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadApprovalRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.approval.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  attachmentsByQuestionId: Schema.optional(UserInputAttachments),
  createdAt: IsoDateTime,
});

// Closes an async question without answering it. The agent is not messaged;
// the composer is simply released. Native callback questions cannot be dismissed
// this way because the provider is blocked waiting on a reply.
const ThreadUserInputDismissCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.dismiss"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  createdAt: IsoDateTime,
});

const ThreadCheckpointRevertCommand = Schema.Struct({
  type: Schema.Literal("thread.checkpoint.revert"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

// A separate command makes older servers reject history-only rewinds rather than
// ignoring an unfamiliar option and restoring files.
const ThreadConversationRevertCommand = Schema.Struct({
  ...ThreadCheckpointRevertCommand.fields,
  type: Schema.Literal("thread.conversation.revert"),
});

const ThreadSessionStopCommand = Schema.Struct({
  agentLifecycle: AgentLifecycleGuard,
  handoffWaitId: Schema.optionalKey(TrimmedNonEmptyString),
  type: Schema.Literal("thread.session.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
  // Settle-cleanup stops are conditional: the decider drops the stop if the
  // thread was re-engaged (unsettled, session starting/running, or a queued
  // turn start) between the settle and this command. Guarding in the decider
  // closes the race a post-settle snapshot read cannot: commands are decided
  // serially against the authoritative read model.
  onlyIfSettled: Schema.optional(Schema.Boolean),
});

/**
 * The user's opt-in (or opt-out) to go with a decision's recommendation if
 * its deadline passes without a reply. Clients only: no agent tool sends it,
 * so an agent can never authorize itself. `openedAt` binds it to the version
 * the user saw; a changed decision refuses it.
 */
export const ProjectStatusAutomateCommand = Schema.Struct({
  type: Schema.Literal("project.status.automate"),
  commandId: CommandId,
  projectId: ProjectId,
  statusId: ProjectStatusId,
  openedAt: IsoDateTime,
  enabled: Schema.Boolean,
  createdAt: IsoDateTime,
});

/**
 * The user checks a finished workstream off the Status panel (`dismissed`),
 * or undoes that. Clients only. `updatedAt` is the version the user saw:
 * dismissing is refused once the coordinator has written the record since,
 * so a row that moved back to active work can never be hidden by a stale
 * click. Undo only clears the mark and never rewrites the record.
 */
export const ProjectStatusDismissCommand = Schema.Struct({
  type: Schema.Literal("project.status.dismiss"),
  commandId: CommandId,
  projectId: ProjectId,
  statusId: ProjectStatusId,
  updatedAt: IsoDateTime,
  dismissed: Schema.Boolean,
  createdAt: IsoDateTime,
});

/** The user adds a task. Clients only. */
export const TaskCreateCommand = Schema.Struct({
  type: Schema.Literal("task.create"),
  commandId: CommandId,
  taskId: TaskId,
  title: TrimmedNonEmptyString,
  notes: Schema.optional(Schema.String),
  home: TaskHome,
  recurrence: Schema.optional(TaskRecurrence),
  links: Schema.optional(TaskLinks),
  orderKey: Schema.optional(Schema.NullOr(TaskOrderKey)),
  importSource: Schema.optional(TaskImportSource),
  createdAt: IsoDateTime,
});

/**
 * The user edits a task. Completing a recurring task also adds its next
 * occurrence. Clients only.
 */
export const TaskUpdateCommand = Schema.Struct({
  type: Schema.Literal("task.update"),
  commandId: CommandId,
  taskId: TaskId,
  patch: TaskPatch,
  createdAt: IsoDateTime,
});

/**
 * The user deletes a task. For a repeating one, `scope` follows Lucive:
 * "occurrence" (the default) skips it and opens the next; "series" stops
 * repeating and deletes this pending occurrence.
 */
export const TaskDeleteCommand = Schema.Struct({
  type: Schema.Literal("task.delete"),
  commandId: CommandId,
  taskId: TaskId,
  scope: Schema.optional(TaskDeleteScope),
  createdAt: IsoDateTime,
});

/**
 * The user adds (`accept`) or dismisses a coordinator's proposed task.
 * Clients only, so a coordinator can never accept its own proposal. `patch`
 * lets the user adjust the task while adding it.
 */
export const TaskProposalRespondCommand = Schema.Struct({
  type: Schema.Literal("task.proposal.respond"),
  commandId: CommandId,
  taskId: TaskId,
  accept: Schema.Boolean,
  patch: Schema.optional(TaskPatch),
  createdAt: IsoDateTime,
});

/**
 * Records that the user handed a task to a coordinator or a new agent. The
 * client sends the brief itself; this links the task to that thread.
 */
export const TaskHandoffCommand = Schema.Struct({
  type: Schema.Literal("task.handoff"),
  commandId: CommandId,
  taskId: TaskId,
  handoff: Schema.NullOr(TaskHandoff),
  /**
   * Also send these tasks (this one included) to the receiving thread as one
   * handoff message, queued until it is idle. Put it on the last handoff of
   * a batch.
   */
  deliver: Schema.optional(TaskHandoffDelivery),
  createdAt: IsoDateTime,
});

/** The user's intent line for one week, month or year. Empty text clears it. */
export const TaskIntentSetCommand = Schema.Struct({
  type: Schema.Literal("task.intent.set"),
  commandId: CommandId,
  horizon: TaskHorizon,
  startsOn: TaskLocalDate,
  text: Schema.String,
  createdAt: IsoDateTime,
});

/**
 * The user undoes every task change the Assistant made in one turn of its
 * thread: each task goes back to its record before that turn. Tasks changed
 * again since are left alone. Clients only.
 */
export const TaskUndoTurnCommand = Schema.Struct({
  type: Schema.Literal("task.undo-turn"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  createdAt: IsoDateTime,
});

const DispatchableClientOrchestrationCommand = Schema.Union([
  TaskCreateCommand,
  TaskUpdateCommand,
  TaskDeleteCommand,
  TaskProposalRespondCommand,
  TaskHandoffCommand,
  TaskIntentSetCommand,
  TaskUndoTurnCommand,
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectReorderCommand,
  ProjectDeleteCommand,
  ProjectStatusAutomateCommand,
  ProjectStatusDismissCommand,
  ThreadCreateCommand,
  ThreadDeleteCommand,
  QuietRetryCommand,
  QuietReadCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadSettleCommand,
  ThreadUnsettleCommand,
  ThreadSnoozeCommand,
  ThreadUnsnoozeCommand,
  ThreadPinCommand,
  ThreadUnpinCommand,
  ThreadPinReorderCommand,
  ThreadActiveReorderCommand,
  ThreadMetaUpdateCommand,
  ThreadPullRequestLinkCommand,
  ThreadPullRequestUnlinkCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadTurnStartCommand,
  ThreadTurnInterruptCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadUserInputDismissCommand,
  ThreadCheckpointRevertCommand,
  ThreadConversationRevertCommand,
  ThreadSessionStopCommand,
]);
export type DispatchableClientOrchestrationCommand =
  typeof DispatchableClientOrchestrationCommand.Type;

export const ClientOrchestrationCommand = Schema.Union([
  TaskCreateCommand,
  TaskUpdateCommand,
  TaskDeleteCommand,
  TaskProposalRespondCommand,
  TaskHandoffCommand,
  TaskIntentSetCommand,
  TaskUndoTurnCommand,
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectReorderCommand,
  ProjectDeleteCommand,
  ProjectStatusAutomateCommand,
  ProjectStatusDismissCommand,
  ThreadCreateCommand,
  ThreadDeleteCommand,
  QuietRetryCommand,
  QuietReadCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadSettleCommand,
  ThreadUnsettleCommand,
  ThreadSnoozeCommand,
  ThreadUnsnoozeCommand,
  ThreadPinCommand,
  ThreadUnpinCommand,
  ThreadPinReorderCommand,
  ThreadActiveReorderCommand,
  ThreadMetaUpdateCommand,
  ThreadPullRequestLinkCommand,
  ThreadPullRequestUnlinkCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ClientThreadTurnStartCommand,
  ThreadTurnInterruptCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadUserInputDismissCommand,
  ThreadCheckpointRevertCommand,
  ThreadConversationRevertCommand,
  ThreadSessionStopCommand,
]);
export type ClientOrchestrationCommand = typeof ClientOrchestrationCommand.Type;

/** Commands whose handoff guards must survive the wire even when a peer is downgraded. */
export function isGuardedHandoffCommand(command: ClientOrchestrationCommand): boolean {
  return !!(
    (command.type === "thread.create" && command.handoffHold) ||
    (command.type === "thread.archive" && command.handoff?.releaseHash) ||
    (command.type === "thread.session.stop" && command.handoffWaitId) ||
    (command.type === "thread.unarchive" && command.handoffRelease)
  );
}

const ThreadSessionSetCommand = Schema.Struct({
  type: Schema.Literal("thread.session.set"),
  commandId: CommandId,
  threadId: ThreadId,
  session: OrchestrationSession,
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantDeltaCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.delta"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  delta: Schema.String,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadMessageReasoningDeltaCommand = Schema.Struct({
  type: Schema.Literal("thread.message.reasoning.delta"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  delta: Schema.String,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadMessageReasoningCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.message.reasoning.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadHistoryImportCommand = Schema.Struct({
  type: Schema.Literal("thread.history.import"),
  commandId: CommandId,
  threadId: ThreadId,
  messages: Schema.Array(
    Schema.Struct({
      messageId: MessageId,
      role: Schema.Literals(["user", "assistant"]),
      text: Schema.String,
      createdAt: IsoDateTime,
      /** Already stored under this server's attachments dir. Fork-owned. */
      attachments: Schema.optional(Schema.Array(ChatAttachment)),
    }),
  ).check(Schema.isNonEmpty()),
  /**
   * A further page of an import into a thread that has no turns yet (the
   * Assistant's full history arrives in pages). Messages already present are
   * skipped. Fork-owned.
   */
  append: Schema.optional(Schema.Boolean),
  /**
   * Older history brought into a live thread (the Assistant's conversation
   * from a copy left on another machine). Allowed while the thread has turns,
   * but not while one runs; messages already present are skipped and the
   * thread's settle state is left alone. Fork-owned.
   */
  backfill: Schema.optional(Schema.Boolean),
});

/**
 * Persists a user message without starting a turn. Used by worktree bootstraps
 * so the send is durable while the worktree is still being prepared; the
 * turn that follows references the same message id.
 */
const ThreadMessageUserAppendCommand = Schema.Struct({
  type: Schema.Literal("thread.message.user.append"),
  statusAnswers: Schema.optionalKey(Schema.Array(StatusResponse)),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment),
    context: Schema.optional(OrchestrationMessageContext),
    source: Schema.optional(OrchestrationMessageSource),
  }),
  createdAt: IsoDateTime,
});

const ThreadProposedPlanUpsertCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.upsert"),
  commandId: CommandId,
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
  createdAt: IsoDateTime,
});

const ThreadTurnDiffCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.diff.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  completedAt: IsoDateTime,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.optional(MessageId),
  checkpointTurnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadActivityAppendCommand = Schema.Struct({
  agentLifecycle: AgentLifecycleGuard,
  type: Schema.Literal("thread.activity.append"),
  commandId: CommandId,
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
  createdAt: IsoDateTime,
});

const ThreadRevertCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.revert.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadTitleGenerateCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.title.generate.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  expectedTitle: TrimmedNonEmptyString,
  expectedVersion: Schema.NullOr(CommandId),
  title: TrimmedNonEmptyString,
  needsRefinement: Schema.Boolean,
});

const ThreadTitleRefineCommand = Schema.Struct({
  type: Schema.Literal("thread.title.refine"),
  commandId: CommandId,
  threadId: ThreadId,
  expectedVersion: CommandId,
});

const ThreadTitleRegenerationCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.title.regeneration.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: CommandId,
  title: Schema.optional(TrimmedNonEmptyString),
});

const ThreadPullRequestSyncCommand = Schema.Struct({
  type: Schema.Literal("thread.pull-request.sync"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  snapshotSequence: NonNegativeInt,
  expected: Schema.Struct({
    workspaceRoot: TrimmedNonEmptyString,
    branch: Schema.NullOr(TrimmedNonEmptyString),
    worktreePath: Schema.NullOr(TrimmedNonEmptyString),
    linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
    branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  }),
  branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  linkedPullRequest: Schema.optional(ThreadLinkedPullRequest),
});

const ThreadPullRequestLinkSyncCommand = Schema.Struct({
  type: Schema.Literal("thread.pull-request-link.sync"),
  commandId: CommandId,
  threadId: ThreadId,
  ...ThreadPullRequestKey.fields,
  snapshot: ThreadPullRequestSnapshot,
  stack: Schema.NullOr(ThreadPullRequestStack),
});

/** Records a schedule's last run. Server only. */
const ProjectScheduleRecordCommand = Schema.Struct({
  type: Schema.Literal("project.schedule.record"),
  commandId: CommandId,
  projectId: ProjectId,
  scheduleId: ProjectScheduleId,
  run: ProjectScheduleRun,
  createdAt: IsoDateTime,
});

/** One agent write to one schedule, from the schedule tools. Server only. */
const ProjectScheduleAgentChangeCommand = Schema.Struct({
  type: Schema.Literal("project.schedule.agent-change"),
  commandId: CommandId,
  projectId: ProjectId,
  actorThreadId: ThreadId,
  /** The user's Assistant on a linked server; then `actorThreadId` is its thread there. */
  remoteActor: Schema.optional(ReachRemoteActor),
  change: ProjectScheduleAgentChange,
  createdAt: IsoDateTime,
});

/** One coordinator write to the Status board, from `cp_status_set`. Server only. */
const ProjectStatusSetCommand = Schema.Struct({
  type: Schema.Literal("project.status.set"),
  commandId: CommandId,
  projectId: ProjectId,
  actorThreadId: Schema.optionalKey(ThreadId),
  expectedRevision: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  actor: Schema.optionalKey(Schema.Literal("status-model")),
  /** The user's Assistant on a linked server; then `actorThreadId` is its thread there. */
  remoteActor: Schema.optional(ReachRemoteActor),
  change: ProjectStatusChange,
  createdAt: IsoDateTime,
});

/** One write by the app itself, for `project.status.track`. */
export const ProjectStatusTrack = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("fact"), text: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("link"), agents: Schema.Array(ThreadId) }),
  Schema.Struct({
    kind: Schema.Literal("add"),
    title: TrimmedNonEmptyString,
    summary: TrimmedNonEmptyString,
    nextDeploy: Schema.Boolean,
    agents: Schema.Array(ThreadId),
    reason: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("move"),
    nextDeploy: Schema.Boolean,
    reason: TrimmedNonEmptyString,
  }),
]);
export type ProjectStatusTrack = typeof ProjectStatusTrack.Type;

/**
 * The app's own write to a Status line: a fact it observed, or routine upkeep.
 * Server only, so no client, tool or linked machine can send it. `fact` adds
 * history and never changes the line, so it is not refused for a changed
 * `expectedRevision`. `link` and `move` are. `add` expects null.
 */
const ProjectStatusTrackCommand = Schema.Struct({
  type: Schema.Literal("project.status.track"),
  commandId: CommandId,
  projectId: ProjectId,
  statusId: ProjectStatusId,
  createdAt: IsoDateTime,
  expectedRevision: Schema.NullOr(IsoDateTime),
  track: ProjectStatusTrack,
});

/** A version-checked user action on a Status row. Server only. */
const ProjectStatusActionCommand = Schema.Struct({
  type: Schema.Literal("project.status.action"),
  projectId: ProjectId,
  commandId: CommandId,
  coordinatorThreadId: ThreadId,
  statusId: ProjectStatusId,
  version: IsoDateTime,
  action: Schema.Literals([
    "done",
    "prepare-task",
    "task-added",
    "undo-done",
    "next-deploy",
    "everything-else",
  ]),
  taskId: TaskId,
  createdAt: IsoDateTime,
});

/** The app closes finished work a confirmed release contains. Server only. */
const ProjectStatusCloseCommand = Schema.Struct({
  type: Schema.Literal("project.status.close"),
  commandId: CommandId,
  projectId: ProjectId,
  statusId: ProjectStatusId,
  updatedAt: IsoDateTime,
  as: ProjectStatusClosedAs,
  /** The line kept in the row's history. */
  text: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

/** Records how a decision's passed deadline was handled. Server only. */
const ProjectStatusDeadlineCommand = Schema.Struct({
  type: Schema.Literal("project.status.deadline"),
  commandId: CommandId,
  projectId: ProjectId,
  statusId: ProjectStatusId,
  /** The decision version handled; a newer version refuses it. */
  openedAt: IsoDateTime,
  outcome: ProjectStatusDeadlineOutcome,
  createdAt: IsoDateTime,
});

/** A coordinator proposes a task for the user, from `cp_task_propose`. Server only. */
const TaskProposeCommand = Schema.Struct({
  type: Schema.Literal("task.propose"),
  commandId: CommandId,
  taskId: TaskId,
  projectId: ProjectId,
  /** Optional task assignment, independent of the Project that proposed it. */
  targetProjectId: Schema.optional(ProjectId),
  actorThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  notes: Schema.optional(Schema.String),
  home: TaskHome,
  statusId: Schema.optional(ProjectStatusId),
  createdAt: IsoDateTime,
});

/**
 * The fields `cp_task_update` and `cp_task_reorder` may change. Absent keeps;
 * an empty `notes` clears.
 */
export const TaskAgentPatch = Schema.Struct({
  title: Schema.optional(TrimmedNonEmptyString),
  notes: Schema.optional(Schema.String),
  home: Schema.optional(TaskHome),
  status: Schema.optional(TaskStatus),
  orderKey: Schema.optional(Schema.NullOr(TaskOrderKey)),
  /** A repeat rule for a task on a day; null stops the series (this occurrence stays). */
  recurrence: Schema.optional(Schema.NullOr(TaskRecurrence)),
  /** What the task is about; null clears every link. */
  links: Schema.optional(Schema.NullOr(TaskLinks)),
  /** The user's "Not yet" on completing it once its workstream finished; null shows the prompt again. */
  completionPromptDismissedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type TaskAgentPatch = typeof TaskAgentPatch.Type;

/**
 * The Assistant adds a task straight to the user's list, from
 * `cp_task_propose` when its settings say "Add directly". Server only.
 */
const TaskAgentCreateCommand = Schema.Struct({
  type: Schema.Literal("task.agent.create"),
  commandId: CommandId,
  taskId: TaskId,
  actorThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  notes: Schema.optional(Schema.String),
  home: TaskHome,
  recurrence: Schema.optional(TaskRecurrence),
  links: Schema.optional(TaskLinks),
  createdAt: IsoDateTime,
});

/**
 * An agent edits a task from `cp_task_update`: the Assistant any task, a
 * coordinator only its own Project's proposals. Server only.
 */
const TaskAgentUpdateCommand = Schema.Struct({
  type: Schema.Literal("task.agent.update"),
  commandId: CommandId,
  taskId: TaskId,
  actorThreadId: ThreadId,
  patch: TaskAgentPatch,
  createdAt: IsoDateTime,
});

/**
 * The Assistant deletes a task from `cp_task_delete`, like the user's Delete:
 * the record leaves the list and Task Sync tombstones it. Server only.
 */
const TaskAgentDeleteCommand = Schema.Struct({
  type: Schema.Literal("task.agent.delete"),
  commandId: CommandId,
  taskId: TaskId,
  actorThreadId: ThreadId,
  /**
   * For a repeating task: "occurrence" skips this one and opens the next, as
   * Lucive's delete of one occurrence does; "series" stops the repeat and
   * deletes this pending occurrence, as Lucive's Stop repeating does.
   */
  scope: Schema.optional(TaskDeleteScope),
  createdAt: IsoDateTime,
});

/**
 * The Assistant hands a task to a thread (or clears the handoff) from
 * `cp_task_handoff`, like the user's Hand to agent menu. Server only.
 */
const TaskAgentHandoffCommand = Schema.Struct({
  type: Schema.Literal("task.agent.handoff"),
  commandId: CommandId,
  taskId: TaskId,
  actorThreadId: ThreadId,
  handoff: Schema.NullOr(TaskHandoff),
  deliver: Schema.optional(TaskHandoffDelivery),
  createdAt: IsoDateTime,
});

/**
 * The Assistant adds (`accept`) or dismisses a waiting proposal for the user,
 * from `cp_task_proposal_respond`, only when the user asked. `patch` adjusts
 * the task while adding it. Server only.
 */
const TaskAgentRespondCommand = Schema.Struct({
  type: Schema.Literal("task.agent.respond"),
  commandId: CommandId,
  taskId: TaskId,
  actorThreadId: ThreadId,
  accept: Schema.Boolean,
  patch: Schema.optional(TaskAgentPatch),
  createdAt: IsoDateTime,
});

/**
 * The Assistant brings a deleted task back from `cp_task_restore`: `task` is
 * its last record from the event log, written again under the same id so a
 * synced task's tombstone is lifted rather than a copy made. Server only.
 */
const TaskAgentRestoreCommand = Schema.Struct({
  type: Schema.Literal("task.agent.restore"),
  commandId: CommandId,
  taskId: TaskId,
  actorThreadId: ThreadId,
  task: Task,
  createdAt: IsoDateTime,
});

/**
 * Records pulled from the synced task store. The server's Task Sync only;
 * Control Plane-only fields (links, proposals, handoffs) stay as stored.
 */
const TaskSyncApplyCommand = Schema.Struct({
  type: Schema.Literal("task.sync.apply"),
  commandId: CommandId,
  tasks: Schema.Array(Task),
  removedTaskIds: Schema.Array(TaskId),
  removedTaskVersions: Schema.optional(Schema.Record(Schema.String, IsoDateTime)),
  localVersions: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        updated: Schema.NullOr(IsoDateTime),
        deleted: Schema.NullOr(IsoDateTime),
      }),
    ),
  ),
  intents: Schema.Array(TaskIntent),
  removedIntents: Schema.Array(Schema.Struct({ horizon: TaskHorizon, startsOn: TaskLocalDate })),
  createdAt: IsoDateTime,
});

const InternalOrchestrationCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.quiet.publish"),
    commandId: CommandId,
    threadId: ThreadId,
    quietThread: QuietThreadState,
    createdAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("project.coordinator.restore"),
    commandId: CommandId,
    projectId: ProjectId,
    // Decoded against the historical event schema by the move service and decider.
    events: Schema.Array(Schema.Unknown),
    removeThreads: Schema.Array(ThreadId),
    meta: Schema.Unknown,
  }),
  TaskProposeCommand,
  TaskAgentCreateCommand,
  TaskAgentUpdateCommand,
  TaskAgentDeleteCommand,
  TaskAgentRestoreCommand,
  TaskAgentRespondCommand,
  TaskAgentHandoffCommand,
  TaskSyncApplyCommand,
  ProjectStatusSetCommand,
  ProjectStatusCloseCommand,
  ProjectStatusTrackCommand,
  ProjectStatusDeadlineCommand,
  ProjectStatusActionCommand,
  ProjectScheduleRecordCommand,
  ProjectScheduleAgentChangeCommand,
  ThreadAutoSettleCommand,
  ThreadPullRequestSyncCommand,
  ThreadPullRequestLinkSyncCommand,
  ThreadSessionSetCommand,
  ThreadMessageAssistantDeltaCommand,
  ThreadMessageAssistantCompleteCommand,
  ThreadMessageReasoningDeltaCommand,
  ThreadMessageReasoningCompleteCommand,
  ThreadHistoryImportCommand,
  ThreadMessageUserAppendCommand,
  ThreadProposedPlanUpsertCommand,
  ThreadTurnDiffCompleteCommand,
  ThreadActivityAppendCommand,
  ThreadRevertCompleteCommand,
  ThreadTitleRegenerationCompleteCommand,
  ThreadTitleGenerateCompleteCommand,
  ThreadTitleRefineCommand,
  ThreadPullRequestSyncCommand,
  ThreadPullRequestLinkSyncCommand,
]);
export type InternalOrchestrationCommand = typeof InternalOrchestrationCommand.Type;

export const OrchestrationCommand = Schema.Union([
  DispatchableClientOrchestrationCommand,
  InternalOrchestrationCommand,
]);
export type OrchestrationCommand = typeof OrchestrationCommand.Type;

export const OrchestrationEventType = Schema.Literals([
  "thread.history-restored",
  "project.created",
  "project.meta-updated",
  "project.deleted",
  "project.schedule-run-recorded",
  "project.status-updated",
  "task.updated",
  "task.intent-updated",
  "thread.created",
  "thread.deleted",
  "thread.archived",
  "thread.unarchived",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.meta-updated",
  "thread.pull-request-linked",
  "thread.pull-request-unlinked",
  "thread.pull-request-synced",
  "thread.runtime-mode-set",
  "thread.interaction-mode-set",
  "thread.message-sent",
  "thread.turn-start-requested",
  "thread.turn-interrupt-requested",
  "thread.approval-response-requested",
  "thread.user-input-response-requested",
  "thread.checkpoint-revert-requested",
  "thread.reverted",
  "thread.session-stop-requested",
  "thread.session-set",
  "thread.proposed-plan-upserted",
  "thread.turn-diff-completed",
  "thread.activity-appended",
]);
export type OrchestrationEventType = typeof OrchestrationEventType.Type;

export const OrchestrationAggregateKind = Schema.Literals(["project", "thread", "task"]);
export type OrchestrationAggregateKind = typeof OrchestrationAggregateKind.Type;
export const OrchestrationActorKind = Schema.Literals(["client", "server", "provider"]);

export const ProjectCreatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  // Optional so persisted events from older servers still decode.
  faviconPath: Schema.optional(Schema.NullOr(ProjectFaviconPath)),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  mark: OptionalProjectMark,
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ProjectMetaUpdatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  autoPull: Schema.optional(Schema.Boolean),
  faviconPath: Schema.optional(Schema.NullOr(ProjectFaviconPath)),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  mark: OptionalProjectMark,
  // Null clears the key (the project changed between Projects and workspaces).
  orderKey: Schema.optional(Schema.NullOr(ProjectOrderKey)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  // The full resolved marker, never the command's patch.
  assistant: Schema.optional(Schema.NullOr(ProjectAssistant)),
  updatedAt: IsoDateTime,
});

export const ProjectDeletedPayload = Schema.Struct({
  projectId: ProjectId,
  deletedAt: IsoDateTime,
});

/** Leaves the Project's `updatedAt` alone, so a run never reorders the sidebar. */
export const ProjectScheduleRunRecordedPayload = Schema.Struct({
  projectId: ProjectId,
  scheduleId: ProjectScheduleId,
  run: ProjectScheduleRun,
});

/** One Status record written or removed (`status: null`). Leaves the Project's `updatedAt` alone. */
export const ProjectStatusUpdatedPayload = Schema.Struct({
  projectId: ProjectId,
  statusId: ProjectStatusId,
  status: Schema.NullOr(ProjectStatus),
  update: Schema.optionalKey(ProjectStatusUpdate),
});

/** One task written or removed (`task: null`). */
export const TaskRecordUpdatedPayload = Schema.Struct({
  taskId: TaskId,
  task: Schema.NullOr(Task),
});

/** One period's intent written or cleared (`intent: null`). */
export const TaskIntentUpdatedPayload = Schema.Struct({
  horizon: TaskHorizon,
  startsOn: TaskLocalDate,
  intent: Schema.NullOr(TaskIntent),
});

export const ThreadCreatedPayload = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  createdByThreadId: Schema.optional(ThreadId),
});

export const ThreadDeletedPayload = Schema.Struct({
  threadId: ThreadId,
  deletedAt: IsoDateTime,
});

export const ThreadArchivedPayload = Schema.Struct({
  threadId: ThreadId,
  archivedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnarchivedPayload = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});

export const ThreadSettledPayload = Schema.Struct({
  threadId: ThreadId,
  settledAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnsettledPayload = Schema.Struct({
  threadId: ThreadId,
  reason: Schema.Literals(["user", "activity"]),
  updatedAt: IsoDateTime,
});

export const ThreadSnoozedPayload = Schema.Struct({
  threadId: ThreadId,
  snoozedUntil: IsoDateTime,
  snoozedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnsnoozedPayload = Schema.Struct({
  threadId: ThreadId,
  // user: explicit "wake now". activity: real work arrived (user message /
  // session coming alive) and the decider cleared the snooze — mirrors
  // thread.unsettled's activity resets. Timer wakes emit no event: clients
  // derive them from snoozedUntil passing.
  reason: Schema.Literals(["user", "activity"]),
  updatedAt: IsoDateTime,
});

export const ThreadPinnedPayload = Schema.Struct({
  threadId: ThreadId,
  pinnedAt: IsoDateTime,
  // Absent on re-pins of an already-pinned thread (the existing key wins)
  // and on pins from clients that predate reordering.
  pinOrderKey: Schema.optional(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
});

export const ThreadUnpinnedPayload = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});

export const ThreadPinReorderedPayload = Schema.Struct({
  threadId: ThreadId,
  orderKey: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
});

export const ThreadMetaUpdatedPayload = Schema.Struct({
  quietThread: Schema.optionalKey(QuietThreadState),
  threadId: ThreadId,
  // Order updates use this existing event so older clients can ignore the
  // new field while continuing to decode the event stream.
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  title: Schema.optional(TrimmedNonEmptyString),
  /** Intent marker consumed by the title-generation reactor. Keeping this on
      the existing event lets older clients safely ignore the new field. */
  regenerateTitle: Schema.optional(Schema.Literal(true)),
  /** Title at request time, used to avoid overwriting a later manual rename. */
  previousTitle: Schema.optional(TrimmedNonEmptyString),
  /** Pending state shared with clients. Null clears a matching request. */
  titleRegeneration: Schema.optional(Schema.NullOr(ThreadTitleRegeneration)),
  titleState: Schema.optional(Schema.NullOr(ThreadTitleState)),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  // No longer produced; kept so persisted events from before
  // thread.pull-request-linked still decode and replay into the link table.
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  updatedAt: IsoDateTime,
});

export const ThreadPullRequestLinkedPayload = Schema.Struct({
  threadId: ThreadId,
  link: ThreadPullRequestLink,
  updatedAt: IsoDateTime,
});
export type ThreadPullRequestLinkedPayload = typeof ThreadPullRequestLinkedPayload.Type;

export const ThreadPullRequestUnlinkedPayload = Schema.Struct({
  threadId: ThreadId,
  ...ThreadPullRequestKey.fields,
  updatedAt: IsoDateTime,
});
export type ThreadPullRequestUnlinkedPayload = typeof ThreadPullRequestUnlinkedPayload.Type;

export const ThreadPullRequestSyncedPayload = Schema.Struct({
  threadId: ThreadId,
  ...ThreadPullRequestKey.fields,
  snapshot: ThreadPullRequestSnapshot,
  stack: Schema.NullOr(ThreadPullRequestStack),
  updatedAt: IsoDateTime,
});
export type ThreadPullRequestSyncedPayload = typeof ThreadPullRequestSyncedPayload.Type;

export const ThreadRuntimeModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  updatedAt: IsoDateTime,
});

export const ThreadInteractionModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  updatedAt: IsoDateTime,
});

export const ThreadMessageSentPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  context: Schema.optional(OrchestrationMessageContext),
  source: Schema.optional(OrchestrationMessageSource),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadTurnStartRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

export const ThreadTurnInterruptRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

export const ThreadApprovalResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  attachmentsByQuestionId: Schema.optional(UserInputAttachments),
  createdAt: IsoDateTime,
});

export const ThreadCheckpointRevertRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  restoreFiles: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

export const ThreadRevertedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
});

export const ThreadSessionStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

export const ThreadSessionSetPayload = Schema.Struct({
  threadId: ThreadId,
  session: OrchestrationSession,
});

export const ThreadProposedPlanUpsertedPayload = Schema.Struct({
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
});

export const ThreadTurnDiffCompletedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});

export const ThreadActivityAppendedPayload = Schema.Struct({
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
});

/**
 * Which client connection dispatched the command that produced an event.
 * Stamped by the orchestration engine on client-dispatched commands; absent on
 * provider/server-originated events and on commands from clients too old to
 * report it.
 */
export const OrchestrationClientOrigin = Schema.Struct({
  surface: Schema.optional(ClientSurface),
  appVersion: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationClientOrigin = typeof OrchestrationClientOrigin.Type;

export const RemoteManagerIdentity = Schema.Struct({
  machineId: TrimmedNonEmptyString,
  projectId: ProjectId,
  creatorThreadId: ThreadId,
});
export type RemoteManagerIdentity = typeof RemoteManagerIdentity.Type;

export const OrchestrationEventMetadata = Schema.Struct({
  /** Server-stamped when the coordinator first links a row to a manager assignment. */
  statusAssignment: Schema.optionalKey(
    Schema.Struct({
      coordinator: ThreadId,
      manager: ThreadId,
      assignment: MessageId,
      machine: TrimmedNonEmptyString,
      peerProject: ProjectId,
      createdAt: IsoDateTime,
      peerCreatedAt: IsoDateTime,
    }),
  ),
  /** The local thread whose `project.status.set` wrote this row. */
  statusAuthor: Schema.optionalKey(ThreadId),
  /** Authenticated local toolkit sender, never inferred from message contents. */
  localAgentSender: Schema.optionalKey(ThreadId),
  remoteManager: Schema.optionalKey(RemoteManagerIdentity),
  // Admission only. This marker does not grant delegation or lifecycle authority.
  agentExecutionRole: Schema.optionalKey(Schema.Literals(["standing", "manager", "worker"])),
  agentEstimate: Schema.optionalKey(AgentWorkloadEstimate),
  providerTurnId: Schema.optional(TrimmedNonEmptyString),
  providerItemId: Schema.optional(ProviderItemId),
  adapterKey: Schema.optional(TrimmedNonEmptyString),
  requestId: Schema.optional(ApprovalRequestId),
  ingestedAt: Schema.optional(IsoDateTime),
  historyImport: Schema.optional(Schema.Boolean),
  /**
   * The user message was persisted ahead of its turn (worktree bootstrap).
   * Reactors that key off a user message as "turn is starting" wait for the
   * turn-start event instead.
   */
  deferredTurn: Schema.optional(Schema.Boolean),
  origin: Schema.optional(OrchestrationClientOrigin),
});
export type OrchestrationEventMetadata = typeof OrchestrationEventMetadata.Type;

const EventBaseFields = {
  sequence: NonNegativeInt,
  eventId: EventId,
  aggregateKind: OrchestrationAggregateKind,
  aggregateId: Schema.Union([ProjectId, ThreadId, TaskId]),
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  metadata: OrchestrationEventMetadata,
} as const;

export const HistoricalOrchestrationEvent = Schema.Union([
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.created"),
    payload: ProjectCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.meta-updated"),
    payload: ProjectMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.deleted"),
    payload: ProjectDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.schedule-run-recorded"),
    payload: ProjectScheduleRunRecordedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.status-updated"),
    payload: ProjectStatusUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("task.updated"),
    payload: TaskRecordUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("task.intent-updated"),
    payload: TaskIntentUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: ThreadCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.deleted"),
    payload: ThreadDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.archived"),
    payload: ThreadArchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unarchived"),
    payload: ThreadUnarchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.settled"),
    payload: ThreadSettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unsettled"),
    payload: ThreadUnsettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.snoozed"),
    payload: ThreadSnoozedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unsnoozed"),
    payload: ThreadUnsnoozedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pinned"),
    payload: ThreadPinnedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unpinned"),
    payload: ThreadUnpinnedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pin-reordered"),
    payload: ThreadPinReorderedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.meta-updated"),
    payload: ThreadMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pull-request-linked"),
    payload: ThreadPullRequestLinkedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pull-request-unlinked"),
    payload: ThreadPullRequestUnlinkedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pull-request-synced"),
    payload: ThreadPullRequestSyncedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.runtime-mode-set"),
    payload: ThreadRuntimeModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.interaction-mode-set"),
    payload: ThreadInteractionModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.message-sent"),
    payload: ThreadMessageSentPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-start-requested"),
    payload: ThreadTurnStartRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-interrupt-requested"),
    payload: ThreadTurnInterruptRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.approval-response-requested"),
    payload: ThreadApprovalResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.user-input-response-requested"),
    payload: ThreadUserInputResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.checkpoint-revert-requested"),
    payload: ThreadCheckpointRevertRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.reverted"),
    payload: ThreadRevertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-stop-requested"),
    payload: ThreadSessionStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-set"),
    payload: ThreadSessionSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.proposed-plan-upserted"),
    payload: ThreadProposedPlanUpsertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-diff-completed"),
    payload: ThreadTurnDiffCompletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.activity-appended"),
    payload: ThreadActivityAppendedPayload,
  }),
]);
export type HistoricalOrchestrationEvent = typeof HistoricalOrchestrationEvent.Type;
export const OrchestrationEvent = Schema.Union([
  HistoricalOrchestrationEvent,
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.history-restored"),
    payload: Schema.Struct({ threadId: ThreadId, event: HistoricalOrchestrationEvent }),
  }),
]);
export type OrchestrationEvent = typeof OrchestrationEvent.Type;

/** Historical inputs rebuild projections without issuing live provider or delivery requests. */
export function projectionEvent(event: OrchestrationEvent): HistoricalOrchestrationEvent {
  return event.type === "thread.history-restored"
    ? { ...event.payload.event, sequence: event.sequence }
    : event;
}

export const OrchestrationThreadStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationThreadDetailSnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: OrchestrationEvent,
  }),
]);
export type OrchestrationThreadStreamItem = typeof OrchestrationThreadStreamItem.Type;

export const OrchestrationCommandReceiptStatus = Schema.Literals(["accepted", "rejected"]);
export type OrchestrationCommandReceiptStatus = typeof OrchestrationCommandReceiptStatus.Type;

export const TurnCountRange = Schema.Struct({
  fromTurnCount: NonNegativeInt,
  toTurnCount: NonNegativeInt,
}).check(
  Schema.makeFilter(
    (input) =>
      input.fromTurnCount <= input.toTurnCount ||
      new SchemaIssue.InvalidValue({
        message: "fromTurnCount must be less than or equal to toTurnCount",
      }),
    { identifier: "OrchestrationTurnDiffRange" },
  ),
);

export const ThreadTurnDiff = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    diff: Schema.String,
  }),
  { unsafePreserveChecks: true },
);

export const ProviderSessionRuntimeStatus = Schema.Literals([
  "starting",
  "running",
  "stopped",
  "error",
]);
export type ProviderSessionRuntimeStatus = typeof ProviderSessionRuntimeStatus.Type;

const ProjectionThreadTurnStatus = Schema.Literals([
  "running",
  "completed",
  "interrupted",
  "error",
]);
export type ProjectionThreadTurnStatus = typeof ProjectionThreadTurnStatus.Type;

const ProjectionCheckpointRow = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type ProjectionCheckpointRow = typeof ProjectionCheckpointRow.Type;

export const ProjectionPendingApprovalStatus = Schema.Literals(["pending", "resolved"]);
export type ProjectionPendingApprovalStatus = typeof ProjectionPendingApprovalStatus.Type;

export const ProjectionPendingApprovalDecision = Schema.NullOr(ProviderApprovalDecision);
export type ProjectionPendingApprovalDecision = typeof ProjectionPendingApprovalDecision.Type;

export const DispatchResult = Schema.Struct({
  managerPhaseDecisionId: Schema.optionalKey(CommandId),
  sequence: NonNegativeInt,
});
export type DispatchResult = typeof DispatchResult.Type;

export const OrchestrationGetTurnDiffInput = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  }),
  { unsafePreserveChecks: true },
);
export type OrchestrationGetTurnDiffInput = typeof OrchestrationGetTurnDiffInput.Type;

export const OrchestrationGetTurnDiffResult = ThreadTurnDiff;
export type OrchestrationGetTurnDiffResult = typeof OrchestrationGetTurnDiffResult.Type;

export const OrchestrationGetFullThreadDiffInput = Schema.Struct({
  threadId: ThreadId,
  toTurnCount: NonNegativeInt,
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetFullThreadDiffInput = typeof OrchestrationGetFullThreadDiffInput.Type;

export const OrchestrationGetFullThreadDiffResult = ThreadTurnDiff;
export type OrchestrationGetFullThreadDiffResult = typeof OrchestrationGetFullThreadDiffResult.Type;

export const OrchestrationThreadSearchSource = Schema.Literals(["user", "assistant"]);
export type OrchestrationThreadSearchSource = typeof OrchestrationThreadSearchSource.Type;

// The server's SQLite client is synchronous and single-connection. Bound both
// scan input and response size so a search cannot monopolize that connection.
export const OrchestrationSearchThreadsInput = Schema.Struct({
  query: TrimmedString.check(Schema.isMinLength(2), Schema.isMaxLength(200)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type OrchestrationSearchThreadsInput = typeof OrchestrationSearchThreadsInput.Type;

export const OrchestrationThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationThreadSearchMatch = typeof OrchestrationThreadSearchMatch.Type;

export const OrchestrationSearchThreadsResult = Schema.Struct({
  matches: Schema.Array(OrchestrationThreadSearchMatch),
});
export type OrchestrationSearchThreadsResult = typeof OrchestrationSearchThreadsResult.Type;

export const OrchestrationGetWorkflowScriptInput = Schema.Struct({
  threadId: ThreadId,
  /** Absolute path from the workflow's runHandles.scriptPath. The server
   * re-derives containment; the client value is a hint, never trusted. */
  scriptPath: TrimmedNonEmptyString,
});
export type OrchestrationGetWorkflowScriptInput = typeof OrchestrationGetWorkflowScriptInput.Type;

export const OrchestrationGetWorkflowScriptResult = Schema.Struct({
  scriptPath: TrimmedNonEmptyString,
  contents: Schema.String,
  truncated: Schema.Boolean,
});
export type OrchestrationGetWorkflowScriptResult = typeof OrchestrationGetWorkflowScriptResult.Type;

const WORKFLOW_SCRIPT_ERROR_MESSAGES = {
  "invalid-path": "Workflow scripts must be absolute .js paths.",
  "root-unavailable": "Script root unavailable.",
  "not-found": "Script not found.",
  "outside-root": "Script path is outside the workflow scripts root.",
  "not-js": "Resolved script is not a .js file.",
  "not-regular-file": "Script is not a regular file.",
  "changed-during-read": "Script changed between resolution and open.",
  "read-failed": "Script read failed.",
} as const;

export class OrchestrationGetWorkflowScriptError extends Schema.TaggedError<OrchestrationGetWorkflowScriptError>()(
  "OrchestrationGetWorkflowScriptError",
  {
    reason: Schema.Literals([
      "invalid-path",
      "root-unavailable",
      "not-found",
      "outside-root",
      "not-js",
      "not-regular-file",
      "changed-during-read",
      "read-failed",
    ]),
    scriptPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return WORKFLOW_SCRIPT_ERROR_MESSAGES[this.reason];
  }
}

export const OrchestrationRpcSchemas = {
  dispatchCommand: {
    input: ClientOrchestrationCommand,
    output: DispatchResult,
  },
  getWorkflowScript: {
    input: OrchestrationGetWorkflowScriptInput,
    output: OrchestrationGetWorkflowScriptResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  searchThreads: {
    input: OrchestrationSearchThreadsInput,
    output: OrchestrationSearchThreadsResult,
  },
  getArchivedShellSnapshot: {
    input: Schema.Struct({}),
    output: OrchestrationShellSnapshot,
  },
  subscribeThread: {
    input: OrchestrationSubscribeThreadInput,
    output: OrchestrationThreadStreamItem,
  },
  subscribeShell: {
    input: OrchestrationSubscribeShellInput,
    output: OrchestrationShellStreamItem,
  },
} as const;

export class OrchestrationGetSnapshotError extends Schema.TaggedError<OrchestrationGetSnapshotError>()(
  "OrchestrationGetSnapshotError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationDispatchCommandError extends Schema.TaggedError<OrchestrationDispatchCommandError>()(
  "OrchestrationDispatchCommandError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
    bootstrapThreadDisposition: Schema.optional(Schema.Literals(["deleted", "not-created"])),
  },
) {}

export class OrchestrationGetTurnDiffError extends Schema.TaggedError<OrchestrationGetTurnDiffError>()(
  "OrchestrationGetTurnDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetFullThreadDiffError extends Schema.TaggedError<OrchestrationGetFullThreadDiffError>()(
  "OrchestrationGetFullThreadDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationSearchThreadsError extends Schema.TaggedError<OrchestrationSearchThreadsError>()(
  "OrchestrationSearchThreadsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
