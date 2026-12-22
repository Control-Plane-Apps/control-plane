import {
  recommendedAnswerLabel,
  statusDisplayUpdates,
  statusDecisionContext,
  type ProjectStatus,
  type ProjectStatusUpdate,
} from "@cp/contracts";
import { statusReplies } from "@cp/client-runtime/state/projectSummary";
import * as Crypto from "expo-crypto";
import { useSyncExternalStore, useEffect, useRef, useState } from "react";
import { Alert, Keyboard, Linking, Pressable, ScrollView, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop, Path } from "react-native-svg";
import { AppText as Text, AppTextInput } from "../../components/AppText";
import { ShimmeringWorkContent } from "../threads/thread-work-log";
import { Chevron, LineIcon, useStatusColors } from "./PhoneStatusIcons";
import {
  phoneInactiveDot,
  phoneLineLabel,
  selectedAnswers,
  type PhoneLine,
  type Picks,
} from "./phoneStatus.logic";

const replies = statusReplies(() => Crypto.randomUUID());
type Page = { updates: readonly ProjectStatusUpdate[]; before?: number };
export interface PhoneStatusActions {
  scope: string;
  reply?: (row: ProjectStatus, text: string, questionId: string) => Promise<{ queued: boolean }>;
  updating: ReadonlySet<string>;
  history: (status: ProjectStatus, before?: number) => Promise<Page>;
  move: (status: ProjectStatus, next: boolean) => Promise<void>;
  answer: (status: ProjectStatus, answers: ReturnType<typeof selectedAnswers>) => Promise<void>;
}
const deploy = (next: boolean) => (next ? "Next deploy" : "Everything else");
const row = { flexDirection: "row", alignItems: "center" } as const;
const body = { fontSize: 16, lineHeight: 23 };
const pill = {
  minHeight: 40,
  borderRadius: 22,
  justifyContent: "center",
  alignItems: "center",
  flexDirection: "row",
  gap: 6,
} as const;

function History({ line, actions }: { line: PhoneLine; actions: PhoneStatusActions }) {
  const c = useStatusColors();
  const [page, setPage] = useState<Page>();
  const [busy, setBusy] = useState(false);
  const { status } = line;
  const updating = actions.updating.has(status.id);
  const history = actions.history;
  useEffect(() => {
    let active = true;
    void history(status).then(
      (result) => {
        if (active) setPage(result);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [history, status]);
  const more = async () => {
    if (!page?.before || busy) return;
    setBusy(true);
    try {
      const next = await history(status, page.before);
      setPage((old) =>
        old === page ? { ...next, updates: [...page.updates, ...next.updates] } : old,
      );
    } catch (error) {
      Alert.alert("See more", String(error));
    } finally {
      setBusy(false);
    }
  };
  const updates = statusDisplayUpdates(status, page?.updates);
  return (
    <View style={{ marginLeft: 32, marginTop: 8, gap: 14, paddingBottom: 14 }}>
      {status.kind === "your-move" && status.action ? (
        status.url && /^https?:\/\//i.test(status.url) ? (
          <Pressable
            accessibilityRole="link"
            onPress={() =>
              void Linking.openURL(status.url!).catch(() => Alert.alert("Could not open the link"))
            }
          >
            <Text style={{ ...body, color: c.link, textDecorationLine: "underline" }}>
              {status.action}
            </Text>
          </Pressable>
        ) : (
          <Text style={{ ...body, color: c.ink }}>{status.action}</Text>
        )
      ) : null}
      {updating ? (
        <View style={{ gap: 8, paddingVertical: 5 }}>
          <View style={{ height: 12, borderRadius: 6, backgroundColor: c.chip }} />
          <View style={{ width: "68%", height: 12, borderRadius: 6, backgroundColor: c.chip }} />
        </View>
      ) : null}
      {updates.map((update, i) => (
        <View
          key={JSON.stringify([update.at, update.text])}
          style={{ flexDirection: "row", gap: 16 }}
        >
          <Text style={{ ...body, flex: 1, color: i === 0 && !updating ? c.ink : c.muted }}>
            {update.text}
          </Text>
          <Text
            style={{ fontSize: 13, lineHeight: 23, color: c.soft, fontVariant: ["tabular-nums"] }}
          >
            {new Date(update.at)
              .toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", hour12: true })
              .replace(/\s*[AP]M$/i, "")}
          </Text>
        </View>
      ))}
      {page?.before ? (
        <Pressable accessibilityRole="button" disabled={busy} onPress={more} hitSlop={8}>
          <Text style={{ color: c.muted, fontSize: 15, fontWeight: "500" }}>See more</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Questions({
  line,
  picks,
  change,
  send,
  busy,
}: {
  line: PhoneLine;
  picks: Picks;
  change: (p: Picks) => void;
  send: (p: Picks) => void;
  busy: boolean;
}) {
  const c = useStatusColors();
  const multi = line.questions.length > 1;
  return (
    <View style={{ marginLeft: 32, marginTop: multi ? 6 : 8 }}>
      {line.questions.map((q, i) => {
        const id = q.openedAt;
        const choice = picks[id];
        const custom = typeof choice === "object";
        const selected = choice === "recommended";
        const recommended = { ...picks, [id]: "recommended" as const };
        const context = statusDecisionContext(multi ? undefined : line.status.detail, q.why);
        const font = { fontSize: multi ? 14 : 15, fontWeight: "500" } as const;
        return (
          <View
            key={id}
            style={{
              paddingBottom: multi ? 13 : 18,
              borderTopWidth: i ? 1 : 0,
              borderColor: c.rule,
              paddingTop: i ? 11 : 0,
            }}
          >
            <Text style={{ ...body, color: c.ink, fontWeight: "600" }}>{q.question}</Text>
            {context ? (
              <Text style={{ ...body, color: c.muted, marginTop: 2 }}>{context}</Text>
            ) : null}
            <Text style={{ ...body, color: c.ink, marginTop: multi ? 0 : 6 }}>
              {q.recommendation}
            </Text>
            <View
              style={{ ...row, gap: multi ? 6 : 4, marginTop: multi ? 10 : 11, flexWrap: "wrap" }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected }}
                disabled={busy}
                onPress={() =>
                  multi
                    ? change({ ...picks, [id]: selected ? undefined : "recommended" })
                    : send(recommended)
                }
                style={{
                  ...pill,
                  maxWidth: "100%",
                  paddingLeft: multi ? (selected ? 8 : 11) : 14,
                  paddingRight: multi ? 11 : 14,
                  backgroundColor: !multi || selected ? c.ink : c.chip,
                }}
              >
                {selected ? (
                  <Svg width={13} height={13}>
                    <Path d="M2 7l3 3 6-7" fill="none" stroke={c.paper} strokeWidth={1.8} />
                  </Svg>
                ) : null}
                <Text
                  style={{ ...font, flexShrink: 1, color: !multi || selected ? c.paper : c.ink }}
                >
                  {recommendedAnswerLabel(q)}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: custom }}
                disabled={busy}
                onPress={() => change({ ...picks, [id]: custom ? undefined : { custom: "" } })}
                style={{
                  ...pill,
                  paddingHorizontal: multi ? 11 : 10,
                  backgroundColor: custom ? c.ink : multi ? c.chip : "transparent",
                }}
              >
                <Text style={{ ...font, color: custom ? c.paper : multi ? c.ink : c.muted }}>
                  Something else
                </Text>
              </Pressable>
            </View>
            {custom ? (
              <AppTextInput
                autoFocus
                accessibilityLabel={q.question}
                editable={!busy}
                value={choice.custom}
                style={{
                  ...body,
                  color: c.ink,
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: 14,
                  padding: 10,
                  marginTop: 8,
                }}
                onChangeText={(custom) => change({ ...picks, [id]: { custom } })}
                returnKeyType={multi ? "done" : "send"}
                onSubmitEditing={() => {
                  if (!multi) send(picks);
                }}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export function PhoneStatusCard({
  lines,
  line,
  next,
  select,
  hide,
  maxHeight,
  openHeight,
  onMeasure,
  actions,
}: {
  lines: readonly PhoneLine[];
  line: PhoneLine | undefined;
  next: boolean;
  select: (next: boolean, id?: string) => void;
  hide: () => void;
  maxHeight: number;
  openHeight: number | undefined;
  onMeasure: (height: number) => void;
  actions: PhoneStatusActions;
}) {
  const c = useStatusColors();
  const dot = phoneInactiveDot(lines, next);
  const key = JSON.stringify([actions.scope, line?.status.id]);
  const reply = useSyncExternalStore(replies.subscribe, () => replies.read(key));
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [picks, setPicks] = useState<Picks>({});
  const [fade, setFade] = useState(false);
  const height = useRef(0);
  const content = useRef(0);
  const scroll = useRef(0);
  const updateFade = () => setFade(content.current > height.current + scroll.current + 1);
  const multi = !!line && line.questions.length > 1;
  const showSubmit = multi || line?.questions.some((q) => typeof picks[q.openedAt] === "object");
  // Leave the header and at least one scrollable line above the reply controls.
  const replyHeight = Math.max(
    30,
    Math.min(100, (openHeight ?? maxHeight) - (showSubmit ? 168 : 108)),
  );
  const answers = selectedAnswers(line?.questions ?? [], picks);
  const run = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      Alert.alert("Status", error instanceof Error ? error.message : String(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const send = (choices: Picks) => {
    if (!line) return;
    const selected = selectedAnswers(line.questions, choices);
    if (!selected.length) return;
    Keyboard.dismiss();
    void run(() => actions.answer(line.status, selected));
  };
  const header = { color: c.muted, fontSize: 15, fontWeight: "500" } as const;
  return (
    <View
      onLayout={
        openHeight === undefined ? (event) => onMeasure(event.nativeEvent.layout.height) : undefined
      }
      style={{
        marginHorizontal: 12,
        marginBottom: 10,
        paddingTop: 10,
        paddingHorizontal: 18,
        paddingBottom: 6,
        borderRadius: 24,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.paper,
        boxShadow: "0 6px 24px rgba(0,0,0,.06)",
        height: openHeight,
        maxHeight,
      }}
    >
      <View style={{ ...row, height: 36, marginBottom: 6, gap: 14 }}>
        {line ? (
          <>
            <Pressable
              accessibilityRole="button"
              hitSlop={5}
              style={{ ...row, gap: 5, marginLeft: -3, flexShrink: 1 }}
              accessibilityLabel={`Back to ${deploy(next)}`}
              onPress={() => select(next)}
            >
              <Chevron back />
              <Text style={{ fontSize: 16, color: c.muted, flexShrink: 1 }}>{deploy(next)}</Text>
            </Pressable>
            <View style={{ flex: 1 }} />
            <Pressable accessibilityRole="button" hitSlop={5} onPress={() => setMenu(!menu)}>
              <Text style={header}>Move deploy</Text>
            </Pressable>
          </>
        ) : (
          <>
            {[true, false].map((tab) => (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: next === tab }}
                accessibilityLabel={
                  next !== tab && dot ? deploy(tab) + ", " + dot.label : deploy(tab)
                }
                style={{ justifyContent: "center" }}
                hitSlop={5}
                key={deploy(tab)}
                onPress={() => select(tab)}
              >
                <Text
                  style={{
                    fontSize: 16,
                    fontWeight: next === tab ? "600" : "400",
                    color: next === tab ? c.ink : c.soft,
                  }}
                >
                  {deploy(tab)}
                </Text>
                {next !== tab && dot && (
                  <View
                    pointerEvents="none"
                    style={{
                      position: "absolute",
                      end: -9,
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: c[dot.color],
                    }}
                  />
                )}
              </Pressable>
            ))}
            <View style={{ flex: 1 }} />
          </>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Hide Status"
          hitSlop={5}
          onPress={hide}
        >
          <Text style={header}>Hide</Text>
        </Pressable>
      </View>
      <View style={openHeight === undefined ? { flexShrink: 1 } : { flex: 1 }}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          onLayout={(e) => {
            height.current = e.nativeEvent.layout.height;
            updateFade();
          }}
          onContentSizeChange={(_, h) => {
            content.current = h;
            updateFade();
          }}
          onScroll={(e) => {
            scroll.current = e.nativeEvent.contentOffset.y;
            updateFade();
          }}
          scrollEventThrottle={32}
        >
          {line ? (
            <View style={{ borderTopWidth: 1, borderColor: c.rule, paddingTop: 14 }}>
              <View
                accessible
                accessibilityRole="header"
                accessibilityLabel={phoneLineLabel(line)}
                style={{ ...row, gap: 12 }}
              >
                <LineIcon line={line} />
                <Text
                  style={{ flex: 1, fontSize: 17, lineHeight: 22, fontWeight: "600", color: c.ink }}
                >
                  {line.status.title}
                </Text>
              </View>
              {line.questions.length ? (
                <Questions line={line} picks={picks} change={setPicks} send={send} busy={busy} />
              ) : (
                <History key={line.status.updatedAt} line={line} actions={actions} />
              )}
            </View>
          ) : (
            lines
              .filter((l) => l.next === next)
              .map((l) => (
                <Pressable
                  key={l.status.id}
                  accessibilityLabel={phoneLineLabel(l)}
                  accessibilityRole="button"
                  onPress={() => select(next, l.status.id)}
                  style={{ ...row, minHeight: 49, gap: 12, borderTopWidth: 1, borderColor: c.rule }}
                >
                  <LineIcon line={l} />
                  <View style={{ flex: 1 }}>
                    {actions.updating.has(l.status.id) ? (
                      <ShimmeringWorkContent
                        showIcon={false}
                        iconSubtleColor={c.muted}
                        themeAppearance={c.dark ? "dark" : "light"}
                        label={l.status.title}
                        textClassName="text-[16px] leading-[20px] font-medium text-foreground-secondary"
                      />
                    ) : (
                      <Text
                        style={{ fontSize: 16, lineHeight: 20, fontWeight: "500", color: c.ink }}
                      >
                        {l.status.title}
                      </Text>
                    )}
                  </View>
                  <Chevron />
                </Pressable>
              ))
          )}
        </ScrollView>
        {fade ? (
          <View pointerEvents="none" style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}>
            <Svg width="100%" height={40}>
              <Defs>
                <LinearGradient id="fade" x1="0%" y1="0%" x2="0%" y2="100%">
                  <Stop offset="0" stopColor={c.paper} stopOpacity={0} />
                  <Stop offset="1" stopColor={c.paper} />
                </LinearGradient>
              </Defs>
              <Rect width="100%" height="100%" fill="url(#fade)" />
            </Svg>
          </View>
        ) : null}
      </View>
      {line && actions.reply && (
        <View
          style={{ ...row, borderTopWidth: 1, borderColor: c.rule, gap: 8, paddingVertical: 6 }}
        >
          <AppTextInput
            multiline
            maxLength={20000}
            style={{ ...body, color: c.ink, flex: 1, maxHeight: replyHeight }}
            placeholder="Reply to coordinator"
            accessibilityLabel="Reply to coordinator"
            editable={reply.state !== "Sending"}
            value={reply.text}
            onChangeText={(text) => replies.edit(key, text)}
          />
          <Text accessibilityLiveRegion="polite" style={{ color: c.muted }}>
            {reply.state === "Retry" ? "Unconfirmed" : reply.state}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={!reply.text.trim() || reply.state === "Sending"}
            style={{
              ...pill,
              paddingHorizontal: 12,
              backgroundColor: c.ink,
              opacity: reply.text.trim() ? 1 : 0.5,
            }}
            onPress={() =>
              void replies.send(key, (text, id) => actions.reply!(line.status, text, id))
            }
          >
            <Text style={{ color: c.paper }}>{reply.state === "Retry" ? "Retry" : "Send"}</Text>
          </Pressable>
        </View>
      )}
      {showSubmit ? (
        <View
          style={{
            ...row,
            justifyContent: "flex-end",
            gap: 14,
            height: 58,
            marginTop: 2,
            borderTopWidth: 1,
            borderColor: c.rule,
          }}
        >
          {multi ? (
            <Text style={{ fontSize: 15, color: c.soft, fontVariant: ["tabular-nums"] }}>
              {answers.length} of {line?.questions.length}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={busy || !answers.length}
            onPress={() => send(picks)}
            style={{
              ...pill,
              paddingHorizontal: 20,
              backgroundColor: c.ink,
              opacity: answers.length ? 1 : 0.4,
            }}
          >
            <Text style={{ ...header, color: c.paper }}>Submit</Text>
          </Pressable>
        </View>
      ) : null}
      {menu && line ? (
        <>
          <Pressable
            accessibilityLabel="Hide Move deploy"
            style={{ position: "absolute", inset: 0 }}
            onPress={() => setMenu(false)}
          />
          <View
            style={{
              position: "absolute",
              right: 54,
              top: 46,
              borderRadius: 16,
              padding: 6,
              backgroundColor: c.paper,
              borderWidth: 1,
              borderColor: c.border,
              boxShadow: "0 6px 24px rgba(0,0,0,.09)",
            }}
          >
            {[true, false].map((tab) => (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: tab === next }}
                key={deploy(tab)}
                disabled={busy}
                style={{
                  ...row,
                  height: 40,
                  paddingHorizontal: 12,
                  backgroundColor: tab === next ? c.chip : "transparent",
                  borderRadius: 10,
                }}
                onPress={() => {
                  setMenu(false);
                  if (next !== tab) void run(() => actions.move(line.status, tab));
                }}
              >
                <Text style={{ fontSize: 16, color: c.ink }}>{deploy(tab)}</Text>
              </Pressable>
            ))}
          </View>
        </>
      ) : null}
    </View>
  );
}
