import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  RuntimeMode,
} from "@t3tools/contracts";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";
import { useNavigation, useRoute, type RouteProp } from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackNavigationProp,
} from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  createContext,
  use,
  useCallback,
  useMemo,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  type ReactNode,
} from "react";
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  TextInput,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { MaterialRadioIndicator } from "../../components/MaterialRadioIndicator";
import { ThemedSwitch } from "../../components/ThemedSwitch";
import { cn } from "../../lib/cn";
import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import { applyProviderOptionSelection } from "../../lib/providerOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import type { Preferences } from "../../persistence/mobile-preferences";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { serverEnvironment } from "../../state/server";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { MaterialScreenContent } from "../../components/MaterialScreenContent";
import {
  createProviderCatalogRefreshRunner,
  providerCatalogRefreshError,
} from "./provider-catalog-refresh";
import { RUNTIME_MODE_CHOICES, selectableChoices } from "./thread-settings-options";
import {
  canCommitPendingModel,
  displayModelLabel,
  effortStopIndex,
  modelFavoriteKey,
  nearestEffortStop,
  phoneModelCatalog,
  toggleModelFavorite,
} from "./thread-settings-sheet-state";

/**
 * The sheet opens on the effort page at about half height (Phone-Effort) and
 * can be dragged up; the model list (Phone-Model) and the remaining settings
 * push inside it. Used by both sheet routes in Stack.tsx.
 */
export const THREAD_SETTINGS_SHEET_DETENTS = [0.45, 1];

const EMPTY_MODEL_FAVORITES: ReadonlyArray<{
  readonly provider: ProviderInstanceId;
  readonly model: string;
}> = [];
const EFFORT_OPTION_IDS: ReadonlySet<string> = new Set(["reasoningEffort", "effort"]);
const FAST_MODE_OPTION_ID = "fastMode";

/** Blue of the effort level and slider fill (Phone-Effort). */
function useEffortAccent(): string {
  const { themeAppearance } = useAppearancePreferences();
  return themeAppearance === "dark" ? "#3b8ff5" : "#2f86f3";
}

/** Single option inside a submenu panel. */
function ChoiceRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly isLast: boolean;
}) {
  return (
    <Pressable
      accessibilityLabel={props.description ? `${props.label}. ${props.description}` : props.label}
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected }}
      onPress={props.onPress}
      style={Platform.OS === "android" ? { minHeight: 56 } : undefined}
      className={cn(
        "min-h-14 flex-row items-center gap-3 bg-card px-4 py-3 active:bg-subtle",
        !props.isLast && "border-b border-border-subtle",
      )}
    >
      {Platform.OS === "android" ? <MaterialRadioIndicator selected={props.selected} /> : null}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-t3-medium text-foreground">{props.label}</Text>
        {props.description ? (
          <Text className="text-sm leading-5 text-foreground-muted">{props.description}</Text>
        ) : null}
      </View>
      {props.selected && Platform.OS !== "android" ? (
        <SymbolView
          name="checkmark"
          size={16}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="semibold"
        />
      ) : null}
    </Pressable>
  );
}

/** Compact row that opens a single-choice submenu panel. */
function DisclosureRow(props: {
  readonly label: string;
  readonly value: string | undefined;
  readonly onPress: () => void;
  readonly isLast?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={Platform.OS === "android" ? { minHeight: 56 } : undefined}
      className={cn(
        "min-h-12 flex-row items-center gap-2 bg-card px-4 py-2 active:bg-subtle",
        !props.isLast && "border-b border-border-subtle",
      )}
    >
      <Text className="text-base text-foreground">{props.label}</Text>
      <View className="flex-1" />
      {props.value ? (
        <Text className="text-base text-foreground-muted" numberOfLines={1}>
          {props.value}
        </Text>
      ) : null}
      <SymbolView
        name="chevron.right"
        size={12}
        tintColorClassName="accent-icon-subtle"
        type="monochrome"
      />
    </Pressable>
  );
}

function SwitchRow(props: {
  readonly label: string;
  readonly value: boolean;
  readonly onValueChange: (value: boolean) => void;
  readonly isLast?: boolean;
}) {
  return (
    <View
      className={cn(
        "min-h-12 flex-row items-center justify-between bg-card px-4 py-1",
        !props.isLast && "border-b border-border-subtle",
      )}
    >
      <Text className="text-base text-foreground">{props.label}</Text>
      <ThemedSwitch
        accessibilityLabel={props.label}
        onValueChange={props.onValueChange}
        value={props.value}
      />
    </View>
  );
}

/** Round 44pt header button used by the sheet pages (Phone-Model). */
function SheetCircleButton(props: {
  readonly accessibilityLabel: string;
  readonly icon: "xmark";
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      className="size-11 items-center justify-center rounded-full border border-border-subtle bg-card active:opacity-70"
      onPress={props.onPress}
    >
      <SymbolView name={props.icon} size={16} tintColorClassName="accent-icon" type="monochrome" />
    </Pressable>
  );
}

function SheetHeader(props: { readonly title: string; readonly left?: ReactNode }) {
  return (
    <View className="h-11 flex-row items-center px-4">
      <View className="w-11">{props.left}</View>
      <Text
        accessibilityRole="header"
        className="flex-1 text-center text-[17px] leading-[22px] font-t3-semibold text-foreground"
        numberOfLines={1}
      >
        {props.title}
      </Text>
      <View className="w-11" />
    </View>
  );
}

type ThreadSettingsSubmenuPage =
  | { readonly kind: "descriptor"; readonly id: string }
  | { readonly kind: "runtime" };

type ThreadSettingsSessionProps = {
  readonly machineLabel?: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly selectedModel: ModelSelection | null;
  readonly onSelectModel: (option: ModelOption) => void;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly onUpdateOptionSelections: (selections: ReadonlyArray<ProviderOptionSelection>) => void;
  readonly runtimeMode: RuntimeMode;
  readonly onUpdateRuntimeMode: (mode: RuntimeMode) => void;
};

export type ExistingThreadSettingsRouteSession = ThreadSettingsSessionProps & {
  readonly ownerId: string;
};

type ExistingThreadSettingsRouteContextValue = {
  readonly session: ExistingThreadSettingsRouteSession | null;
  readonly present: (session: ExistingThreadSettingsRouteSession) => void;
  readonly clear: (ownerId: string) => void;
};

const ExistingThreadSettingsRouteContext =
  createContext<ExistingThreadSettingsRouteContextValue | null>(null);

/** Bridges the active thread's settings state into the root native sheet route. */
export function ExistingThreadSettingsRouteProvider(props: { readonly children: ReactNode }) {
  const [session, setSession] = useState<ExistingThreadSettingsRouteSession | null>(null);
  const present = useCallback((nextSession: ExistingThreadSettingsRouteSession) => {
    setSession(nextSession);
  }, []);
  const clear = useCallback((ownerId: string) => {
    setSession((current) => (current?.ownerId === ownerId ? null : current));
  }, []);
  const value = useMemo(() => ({ session, present, clear }), [clear, present, session]);

  return (
    <ExistingThreadSettingsRouteContext.Provider value={value}>
      {props.children}
    </ExistingThreadSettingsRouteContext.Provider>
  );
}

export function useExistingThreadSettingsRoutePresentation() {
  const value = use(ExistingThreadSettingsRouteContext);
  if (!value) {
    throw new Error(
      "useExistingThreadSettingsRoutePresentation must be used inside ExistingThreadSettingsRouteProvider.",
    );
  }
  return value;
}

type ThreadSettingsSessionValue = {
  readonly machineLabel: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly selectedModel: ModelSelection | null;
  readonly appliedModel: ModelOption | null;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly favoritesLoaded: boolean;
  readonly toggleFavorite: (option: ModelOption) => void;
  readonly runtimeMode: RuntimeMode;
  readonly onUpdateRuntimeMode: (mode: RuntimeMode) => void;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly applyOptionChange: (id: string, value: string | boolean) => void;
  /** Applies a model at once; false when it left the catalog while the sheet was open. */
  readonly selectModel: (option: ModelOption) => boolean;
};

const ThreadSettingsSessionContext = createContext<ThreadSettingsSessionValue | null>(null);

/**
 * Model, effort and runtime changes apply as soon as they are picked, the way
 * the composer chip expects: there is no staged model and no Save step.
 */
function ThreadSettingsSessionProvider(
  props: ThreadSettingsSessionProps & { readonly children: ReactNode },
) {
  const { onSelectModel, onUpdateOptionSelections, optionDescriptors, providerGroups } = props;
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const favoritesLoaded = AsyncResult.isSuccess(preferences);
  const modelFavorites = favoritesLoaded
    ? (preferences.value.modelFavorites ?? EMPTY_MODEL_FAVORITES)
    : EMPTY_MODEL_FAVORITES;
  const favoriteKeys = useMemo(
    () =>
      new Set(
        modelFavorites.map((favorite) => modelFavoriteKey(favorite.provider, favorite.model)),
      ),
    [modelFavorites],
  );
  const toggleFavorite = useCallback(
    (option: ModelOption) => {
      if (!favoritesLoaded) return;
      void Haptics.selectionAsync();
      savePreferences((current: Preferences) => ({
        modelFavorites: toggleModelFavorite(
          current.modelFavorites ?? EMPTY_MODEL_FAVORITES,
          option,
        ),
      }));
    },
    [favoritesLoaded, savePreferences],
  );

  const appliedModel = useMemo(() => {
    const selected = props.selectedModel;
    if (!selected) return null;
    for (const group of props.providerGroups) {
      const match = group.models.find(
        (option) =>
          option.selection.instanceId === selected.instanceId &&
          option.selection.model === selected.model,
      );
      if (match) return match;
    }
    return null;
  }, [props.providerGroups, props.selectedModel]);

  const selectModel = useCallback(
    (option: ModelOption) => {
      if (!canCommitPendingModel(option, providerGroups)) {
        Alert.alert(
          "Model unavailable",
          "Set up this provider on web or desktop, or select another model.",
        );
        return false;
      }
      void Haptics.selectionAsync();
      if (option.key !== appliedModel?.key) onSelectModel(option);
      return true;
    },
    [appliedModel?.key, onSelectModel, providerGroups],
  );

  const applyOptionChange = useCallback(
    (id: string, value: string | boolean) => {
      const next = applyProviderOptionSelection(optionDescriptors, { id, value });
      if (next) onUpdateOptionSelections(next);
    },
    [onUpdateOptionSelections, optionDescriptors],
  );

  const value = useMemo<ThreadSettingsSessionValue>(
    () => ({
      machineLabel: props.machineLabel ?? null,
      environmentId: props.environmentId,
      providerGroups: props.providerGroups,
      selectedModel: props.selectedModel,
      appliedModel,
      favoriteKeys,
      favoritesLoaded,
      toggleFavorite,
      runtimeMode: props.runtimeMode,
      onUpdateRuntimeMode: props.onUpdateRuntimeMode,
      descriptors: props.optionDescriptors,
      applyOptionChange,
      selectModel,
    }),
    [
      appliedModel,
      applyOptionChange,
      favoriteKeys,
      favoritesLoaded,
      props.environmentId,
      props.machineLabel,
      props.onUpdateRuntimeMode,
      props.optionDescriptors,
      props.providerGroups,
      props.runtimeMode,
      props.selectedModel,
      selectModel,
      toggleFavorite,
    ],
  );

  return (
    <ThreadSettingsSessionContext.Provider value={value}>
      {props.children}
    </ThreadSettingsSessionContext.Provider>
  );
}

function useThreadSettingsSession() {
  const value = use(ThreadSettingsSessionContext);
  if (!value) {
    throw new Error("useThreadSettingsSession must be used inside ThreadSettingsSessionProvider.");
  }
  return value;
}

type ThreadSettingsPickerStackParams = {
  ThreadSettingsEffort: undefined;
  ThreadSettingsModels: undefined;
  ThreadSettingsOptions: undefined;
  ThreadSettingsChoice: ThreadSettingsSubmenuPage & { readonly title: string };
};

type ThreadSettingsPickerPresentation = {
  readonly onClose: () => void;
};

const ThreadSettingsPickerStack = createNativeStackNavigator<ThreadSettingsPickerStackParams>();
const ThreadSettingsPickerPresentationContext =
  createContext<ThreadSettingsPickerPresentation | null>(null);

function useThreadSettingsPickerPresentation() {
  const value = use(ThreadSettingsPickerPresentationContext);
  if (!value) {
    throw new Error(
      "useThreadSettingsPickerPresentation must be used inside ThreadSettingsPickerNavigator.",
    );
  }
  return value;
}

type PickerNavigation = NativeStackNavigationProp<ThreadSettingsPickerStackParams>;

const SLIDER_HEIGHT = 72;
const SLIDER_INSET = 13;
const SLIDER_PILL = SLIDER_HEIGHT - 2 * 12;
const SLIDER_DOT = 12;
const SLIDER_THUMB = 40;

/**
 * Pill slider with one stop per effort level (Phone-Effort). The blue fill
 * runs from the left edge to the chosen stop. Tap a stop or drag; a drag
 * previews locally and applies once on release, so the server sees one change.
 * Handlers read the latest layout and choices through `latest`.
 */
function EffortSlider(props: {
  readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly value: string | undefined;
  readonly onChange: (id: string) => void;
}) {
  const accent = useEffortAccent();
  const [width, setWidth] = useState(0);
  const [preview, setPreview] = useState<number | null>(null);
  const committed = effortStopIndex(props.choices, props.value);
  const index = preview ?? committed;
  const count = props.choices.length;
  const start = SLIDER_INSET + SLIDER_PILL / 2;
  const end = width - start;
  const stopX = (stop: number) =>
    count <= 1 ? start : start + (stop * (end - start)) / (count - 1);

  const latest = useRef({
    start,
    end,
    count,
    committed,
    choices: props.choices,
    onChange: props.onChange,
  });
  useLayoutEffect(() => {
    latest.current = {
      start,
      end,
      count,
      committed,
      choices: props.choices,
      onChange: props.onChange,
    };
  });
  const previewRef = useRef<number | null>(null);
  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .minDistance(0)
        .shouldCancelWhenOutside(false)
        .runOnJS(true)
        .onBegin((event) => {
          const next = nearestEffortStop({ ...latest.current, x: event.x });
          previewRef.current = next;
          setPreview(next);
        })
        .onUpdate((event) => {
          const next = nearestEffortStop({ ...latest.current, x: event.x });
          if (next !== previewRef.current) {
            previewRef.current = next;
            void Haptics.selectionAsync();
            setPreview(next);
          }
        })
        .onEnd(() => {
          const next = previewRef.current;
          const choice = next === null ? undefined : latest.current.choices[next];
          if (choice && next !== latest.current.committed) {
            void Haptics.selectionAsync();
            latest.current.onChange(choice.id);
          }
        })
        .onFinalize(() => {
          previewRef.current = null;
          setPreview(null);
        }),
    [],
  );

  const current = props.choices[index];
  const step = (delta: number) => {
    const choice = props.choices[committed + delta];
    if (choice) props.onChange(choice.id);
  };

  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Reasoning"
        accessibilityValue={{ text: current?.label ?? "" }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={(event) =>
          step(event.nativeEvent.actionName === "increment" ? 1 : -1)
        }
        className="w-full rounded-full bg-subtle"
        style={{ height: SLIDER_HEIGHT }}
        onLayout={(event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width)}
      >
        {width > 0 ? (
          <View pointerEvents="none" className="absolute inset-0">
            <View
              className="absolute rounded-full"
              style={{
                left: SLIDER_INSET,
                top: 12,
                height: SLIDER_PILL,
                width: stopX(index) + SLIDER_PILL / 2 - SLIDER_INSET,
                backgroundColor: accent,
              }}
            />
            {props.choices.map((choice, stop) =>
              stop === index ? null : (
                <View
                  key={choice.id}
                  className={cn(
                    "absolute rounded-full",
                    stop > index && "bg-foreground-tertiary opacity-40",
                  )}
                  style={{
                    left: stopX(stop) - SLIDER_DOT / 2,
                    top: (SLIDER_HEIGHT - SLIDER_DOT) / 2,
                    width: SLIDER_DOT,
                    height: SLIDER_DOT,
                    backgroundColor: stop < index ? "rgba(255,255,255,0.28)" : undefined,
                  }}
                />
              ),
            )}
            <View
              className="absolute rounded-full bg-white"
              style={{
                left: stopX(index) - SLIDER_THUMB / 2,
                top: (SLIDER_HEIGHT - SLIDER_THUMB) / 2,
                width: SLIDER_THUMB,
                height: SLIDER_THUMB,
              }}
            />
          </View>
        ) : null}
      </View>
    </GestureDetector>
  );
}

/** First page (Phone-Effort): effort level, the model, fast mode and the rest. */
function ThreadSettingsEffortScreen() {
  const session = useThreadSettingsSession();
  const navigation = useNavigation<PickerNavigation>();
  const insets = useSafeAreaInsets();
  const accent = useEffortAccent();
  const effort = session.descriptors.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select" && EFFORT_OPTION_IDS.has(descriptor.id),
  );
  const fastMode = session.descriptors.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "boolean" }> =>
      descriptor.type === "boolean" && descriptor.id === FAST_MODE_OPTION_ID,
  );
  const choices = effort ? selectableChoices(effort) : [];
  const effortCurrent = effort ? getProviderOptionCurrentValue(effort) : undefined;
  const effortValue = typeof effortCurrent === "string" ? effortCurrent : undefined;
  const effortLabel = effort ? getProviderOptionCurrentLabel(effort) : undefined;
  const modelLabel = displayModelLabel(
    session.appliedModel?.label ?? session.selectedModel?.model ?? "Choose a model",
  );
  const fastOn = fastMode?.currentValue === true;

  return (
    <View className="flex-1 bg-sheet-solid px-5 pt-6" style={{ paddingBottom: insets.bottom + 16 }}>
      <NativeStackScreenOptions options={{ headerShown: false }} />
      <View className="flex-row items-center">
        <View className="w-11 items-center">
          {fastMode ? (
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel={`Fast mode, ${fastOn ? "on" : "off"}`}
              accessibilityState={{ checked: fastOn }}
              className="size-11 items-center justify-center active:opacity-60"
              onPress={() => {
                void Haptics.selectionAsync();
                session.applyOptionChange(fastMode.id, !fastOn);
              }}
            >
              <SymbolView
                name={{ ios: fastOn ? "bolt.fill" : "bolt", android: "bolt" }}
                size={20}
                tintColor={fastOn ? accent : undefined}
                tintColorClassName={fastOn ? undefined : "accent-icon-subtle"}
                type="monochrome"
              />
            </Pressable>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Change model"
          accessibilityValue={{
            text: effortLabel ? `${modelLabel}, ${effortLabel}` : modelLabel,
          }}
          className="min-w-0 flex-1 items-center active:opacity-70"
          onPress={() => navigation.navigate("ThreadSettingsModels")}
        >
          {effortLabel ? (
            <Text
              className="text-[22px] leading-[30px] font-t3-semibold"
              style={{ color: accent }}
              numberOfLines={1}
            >
              {effortLabel}
            </Text>
          ) : null}
          <View className="flex-row items-center gap-1">
            <Text
              className={cn(
                "shrink font-t3-medium",
                effortLabel
                  ? "text-base leading-6 text-foreground-secondary"
                  : "text-[22px] leading-[30px] text-foreground",
              )}
              numberOfLines={1}
            >
              {modelLabel}
            </Text>
            <SymbolView
              name="chevron.right"
              size={13}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
            />
          </View>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="More composer settings"
          className="size-11 items-center justify-center active:opacity-60"
          onPress={() => navigation.navigate("ThreadSettingsOptions")}
        >
          <SymbolView
            name="slider.horizontal.3"
            size={20}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </Pressable>
      </View>
      {effort && choices.length > 1 ? (
        <View className="mt-5">
          <EffortSlider
            choices={choices}
            value={effortValue}
            onChange={(id) => session.applyOptionChange(effort.id, id)}
          />
        </View>
      ) : (
        <Text className="mt-6 text-center text-[15px] text-foreground-muted">
          This model has no reasoning levels.
        </Text>
      )}
    </View>
  );
}

/** Model list (Phone-Model): flat rows, the applied one checked, search at the bottom. */
function ThreadSettingsModelsScreen() {
  const session = useThreadSettingsSession();
  const presentation = useThreadSettingsPickerPresentation();
  const navigation = useNavigation<PickerNavigation>();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const refreshProvidersCommand = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const refreshProviderCatalog = useMemo(
    () => createProviderCatalogRefreshRunner(refreshProvidersCommand),
    [refreshProvidersCommand],
  );
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const refreshProviders = useCallback(() => {
    if (!session.environmentId || isRefreshingProviders) return;
    setIsRefreshingProviders(true);
    void refreshProviderCatalog(session.environmentId).then((result) => {
      setIsRefreshingProviders(false);
      const error = providerCatalogRefreshError(result);
      if (error) Alert.alert("Could not refresh models", error);
    });
  }, [isRefreshingProviders, refreshProviderCatalog, session.environmentId]);

  const rows = useMemo(
    () =>
      phoneModelCatalog({
        groups: session.providerGroups,
        appliedKey: session.appliedModel?.key ?? null,
        favoriteKeys: session.favoriteKeys,
        query,
      }),
    [query, session.appliedModel?.key, session.favoriteKeys, session.providerGroups],
  );

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      className="flex-1 bg-sheet-solid"
    >
      <NativeStackScreenOptions options={{ headerShown: false }} />
      <View className="pt-4">
        <SheetHeader
          title="Model"
          left={
            <SheetCircleButton
              accessibilityLabel="Close"
              icon="xmark"
              onPress={presentation.onClose}
            />
          }
        />
      </View>
      <FlatList
        className="flex-1"
        contentContainerStyle={{ paddingHorizontal: 10, paddingTop: 12, paddingBottom: 12 }}
        data={rows}
        keyExtractor={(row) => row.option.key}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={isRefreshingProviders} onRefresh={refreshProviders} />
        }
        ListEmptyComponent={
          <Text className="px-8 py-10 text-center text-[15px] text-foreground-muted">
            {query.trim().length > 0 ? "No matching models" : "No available models"}
          </Text>
        }
        renderItem={({ item }) => {
          const option = item.option;
          const selected = option.key === session.appliedModel?.key;
          const favorite = session.favoriteKeys.has(option.key);
          const label = displayModelLabel(option.label);
          return (
            <Pressable
              accessibilityRole="radio"
              accessibilityLabel={[
                label,
                item.showProvider ? option.providerLabel : null,
                favorite ? "favorite" : null,
                option.isUnavailable ? "unavailable" : null,
              ]
                .filter(Boolean)
                .join(", ")}
              accessibilityHint={
                favorite
                  ? "Touch and hold to remove from favorites"
                  : "Touch and hold to add to favorites"
              }
              accessibilityState={{ checked: selected, disabled: option.isUnavailable === true }}
              disabled={option.isUnavailable}
              className={cn(
                "h-[46px] flex-row items-center gap-2.5 rounded-[14px] px-3 active:bg-subtle",
                selected && "bg-subtle",
                option.isUnavailable && "opacity-50",
              )}
              onPress={() => {
                if (session.selectModel(option)) navigation.goBack();
              }}
              onLongPress={() => session.toggleFavorite(option)}
            >
              <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
                <Text className="shrink text-[17px] text-foreground" numberOfLines={1}>
                  {label}
                </Text>
                {item.showProvider ? (
                  <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
                    {option.providerLabel}
                  </Text>
                ) : null}
              </View>
              {favorite ? (
                <SymbolView
                  name="star.fill"
                  size={12}
                  tintColorClassName="accent-icon-subtle"
                  type="monochrome"
                />
              ) : null}
              {selected ? (
                <SymbolView
                  name="checkmark"
                  size={17}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                  weight="semibold"
                />
              ) : null}
            </Pressable>
          );
        }}
      />
      <View className="px-5 pt-2" style={{ paddingBottom: Math.max(insets.bottom, 12) + 8 }}>
        <View className="h-12 flex-row items-center gap-3.5 rounded-full border border-border-subtle bg-card px-[15px]">
          <SymbolView
            name="magnifyingglass"
            size={20}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
          <TextInput
            accessibilityLabel="Search models"
            autoCapitalize="none"
            autoCorrect={false}
            className="min-w-0 flex-1 py-0 text-center text-[17px] text-foreground"
            style={{ includeFontPadding: false, textAlignVertical: "center" }}
            placeholder="Search models"
            placeholderTextColorClassName="accent-placeholder"
            selectionColorClassName="accent-primary/32"
            cursorColorClassName="accent-primary"
            returnKeyType="search"
            value={query}
            onChangeText={setQuery}
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear model search"
              className="size-[22px] items-center justify-center"
              onPress={() => setQuery("")}
            >
              <SymbolView
                name="xmark"
                size={14}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
              />
            </Pressable>
          ) : (
            <View className="w-[22px]" />
          )}
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

/** "More composer settings": every option of the model plus runtime. */
function ThreadSettingsOptionsScreen() {
  const session = useThreadSettingsSession();
  const navigation = useNavigation<PickerNavigation>();
  const insets = useSafeAreaInsets();
  const openSubmenu = (submenu: ThreadSettingsSubmenuPage) => {
    const title =
      submenu.kind === "runtime"
        ? "Runtime"
        : (session.descriptors.find(
            (descriptor) => descriptor.type === "select" && descriptor.id === submenu.id,
          )?.label ?? "Option");
    navigation.navigate("ThreadSettingsChoice", { ...submenu, title });
  };

  return (
    <>
      <NativeStackScreenOptions options={{ headerShown: Platform.OS !== "android" }} />
      {Platform.OS === "android" ? (
        <AndroidScreenHeader title="Settings" onBack={() => navigation.goBack()} hideBottomBorder />
      ) : null}
      <MaterialScreenContent>
        <ScrollView
          className="flex-1 bg-sheet-solid"
          contentContainerStyle={{ paddingBottom: insets.bottom + 16, paddingTop: 12 }}
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
        >
          {session.machineLabel ? (
            <View className="flex-row items-center justify-between gap-3 px-5 pb-3">
              <Text className="text-[15px] text-foreground-muted">Machine</Text>
              <Text className="shrink text-[15px] text-foreground" numberOfLines={1}>
                {session.machineLabel}
              </Text>
            </View>
          ) : null}
          <View className="mx-4 overflow-hidden rounded-[24px] border border-border-subtle bg-card">
            {session.descriptors.map((descriptor) =>
              descriptor.type === "select" ? (
                <DisclosureRow
                  key={descriptor.id}
                  label={descriptor.label}
                  value={getProviderOptionCurrentLabel(descriptor)}
                  onPress={() => openSubmenu({ kind: "descriptor", id: descriptor.id })}
                />
              ) : (
                <SwitchRow
                  key={descriptor.id}
                  label={descriptor.label}
                  value={descriptor.currentValue ?? false}
                  onValueChange={(value) => session.applyOptionChange(descriptor.id, value)}
                />
              ),
            )}
            <DisclosureRow
              isLast
              label="Runtime"
              value={
                RUNTIME_MODE_CHOICES.find((choice) => choice.mode === session.runtimeMode)?.label
              }
              onPress={() => openSubmenu({ kind: "runtime" })}
            />
          </View>
        </ScrollView>
      </MaterialScreenContent>
    </>
  );
}

/** Compact choice page pushed by the picker navigator. */
function ThreadSettingsChoiceContent(props: {
  readonly submenu: ThreadSettingsSubmenuPage;
  readonly onSelected: () => void;
}) {
  const insets = useSafeAreaInsets();
  const session = useThreadSettingsSession();
  const descriptorId = props.submenu.kind === "descriptor" ? props.submenu.id : null;

  const activeDescriptor =
    descriptorId !== null
      ? session.descriptors.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === descriptorId,
        )
      : undefined;

  const rows =
    props.submenu.kind === "runtime"
      ? RUNTIME_MODE_CHOICES.map((choice) => ({
          id: choice.mode,
          label: choice.label,
          description: choice.description as string | undefined,
          selected: choice.mode === session.runtimeMode,
          onPress: () => {
            void Haptics.selectionAsync();
            session.onUpdateRuntimeMode(choice.mode);
            props.onSelected();
          },
        }))
      : activeDescriptor?.type === "select"
        ? selectableChoices(activeDescriptor).map((choice) => ({
            id: choice.id,
            label: choice.label,
            description: undefined,
            selected: choice.id === getProviderOptionCurrentValue(activeDescriptor),
            onPress: () => {
              void Haptics.selectionAsync();
              session.applyOptionChange(activeDescriptor.id, choice.id);
              props.onSelected();
            },
          }))
        : null;

  if (!rows) {
    return <View className="flex-1 bg-sheet-solid" />;
  }

  return (
    <ScrollView
      className="flex-1 bg-sheet-solid"
      style={
        Platform.OS === "android"
          ? { width: "100%", maxWidth: 720, alignSelf: "center" }
          : undefined
      }
      contentContainerStyle={{
        paddingBottom: insets.bottom + 12,
        paddingHorizontal: 16,
        paddingTop: 16,
      }}
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
    >
      <View className="overflow-hidden rounded-[24px] border border-border-subtle bg-card">
        {rows.map((row, index) => (
          <ChoiceRow
            key={row.id}
            description={row.description}
            isLast={index === rows.length - 1}
            label={row.label}
            selected={row.selected}
            onPress={row.onPress}
          />
        ))}
      </View>
    </ScrollView>
  );
}

function ThreadSettingsChoiceScreen() {
  const navigation = useNavigation<PickerNavigation>();
  const route = useRoute<RouteProp<ThreadSettingsPickerStackParams, "ThreadSettingsChoice">>();

  return (
    <>
      <NativeStackScreenOptions options={{ headerShown: Platform.OS !== "android" }} />
      {Platform.OS === "android" ? (
        <AndroidScreenHeader
          title={route.params.title}
          onBack={() => navigation.goBack()}
          hideBottomBorder
        />
      ) : null}
      <MaterialScreenContent>
        <ThreadSettingsChoiceContent
          submenu={route.params}
          onSelected={() => navigation.goBack()}
        />
      </MaterialScreenContent>
    </>
  );
}

function ThreadSettingsPickerNavigator(props: ThreadSettingsPickerPresentation) {
  const theme = useUniwindTheme();
  const solidSheetBackground = theme["--color-sheet-solid"];
  const foreground = theme["--color-foreground"];
  const presentation = useMemo(
    () => ({
      onClose: props.onClose,
    }),
    [props.onClose],
  );

  return (
    <ThreadSettingsPickerPresentationContext.Provider value={presentation}>
      <ThreadSettingsPickerStack.Navigator
        initialRouteName="ThreadSettingsEffort"
        screenOptions={{
          animation: Platform.OS === "android" ? "default" : "slide_from_right",
          contentStyle: { backgroundColor: solidSheetBackground },
          gestureEnabled: true,
          headerBackButtonDisplayMode: "minimal",
          headerBackTitle: "",
          headerShown: false,
          headerShadowVisible: false,
          headerStyle: { backgroundColor: solidSheetBackground },
          headerTintColor: foreground,
          headerTitleStyle: { fontSize: 17, fontWeight: "600" },
        }}
      >
        <ThreadSettingsPickerStack.Screen
          name="ThreadSettingsEffort"
          component={ThreadSettingsEffortScreen}
        />
        <ThreadSettingsPickerStack.Screen
          name="ThreadSettingsModels"
          component={ThreadSettingsModelsScreen}
        />
        <ThreadSettingsPickerStack.Screen
          name="ThreadSettingsOptions"
          component={ThreadSettingsOptionsScreen}
          options={{ title: "Settings" }}
        />
        <ThreadSettingsPickerStack.Screen
          name="ThreadSettingsChoice"
          component={ThreadSettingsChoiceScreen}
          options={({ route }) => ({ title: route.params.title })}
        />
      </ThreadSettingsPickerStack.Navigator>
    </ThreadSettingsPickerPresentationContext.Provider>
  );
}

/** Existing-thread model picker hosted by the root RNS form-sheet route. */
export function ExistingThreadSettingsRouteScreen() {
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const presentation = useExistingThreadSettingsRoutePresentation();
  const session = presentation.session;

  useEffect(() => {
    if (session) {
      return;
    }

    navigation.goBack();
  }, [navigation, session]);

  if (!session) {
    return <View className="flex-1 bg-sheet-solid" />;
  }

  const { ownerId: _ownerId, ...settings } = session;

  return (
    <ThreadSettingsSessionProvider {...settings}>
      <ThreadSettingsPickerNavigator onClose={() => navigation.goBack()} />
    </ThreadSettingsSessionProvider>
  );
}

/**
 * Native stack hosted by the New Task navigator's form-sheet route. Keeping
 * the sheet presentation in RNS gives UIKit ownership of nested dismissal,
 * while the model list and settings remain regular pushes inside this navigator.
 */
export function NewTaskThreadSettingsRouteScreen() {
  const flow = useNewTaskFlow();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, object | undefined>>>();
  const optionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: flow.selectedModelOption?.capabilities,
        selections: flow.selectedModel?.options,
      }),
    [flow.selectedModel?.options, flow.selectedModelOption?.capabilities],
  );

  return (
    <ThreadSettingsSessionProvider
      environmentId={flow.selectedEnvironmentId}
      providerGroups={flow.providerGroups}
      selectedModel={flow.selectedModel}
      onSelectModel={(option) => flow.setSelectedModelKey(option.key, option.selection.options)}
      optionDescriptors={optionDescriptors}
      onUpdateOptionSelections={flow.setSelectedModelOptions}
      runtimeMode={flow.runtimeMode}
      onUpdateRuntimeMode={flow.setRuntimeMode}
    >
      <ThreadSettingsPickerNavigator onClose={() => navigation.goBack()} />
    </ThreadSettingsSessionProvider>
  );
}
