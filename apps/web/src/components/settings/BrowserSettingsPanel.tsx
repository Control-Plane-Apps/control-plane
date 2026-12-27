import { useLocation } from "@tanstack/react-router";
import { useState } from "react";

import { isElectron } from "../../env";
import {
  BrowserAppearanceSetting,
  BrowserAutoShowFloatingPreviewSetting,
  BrowserClearDataButton,
  BrowserDefaultProfileRow,
  BrowserDownloadsFolderRow,
  BrowserImportRow,
  BrowserLinkTargetSetting,
  BrowserProfilesRow,
  BrowserRecordingFrameRateSetting,
  BrowserSearchEngineRow,
  BrowserSearchSuggestionsRow,
  BrowserViewportSetting,
  BrowserZoomSetting,
  useBrowserProfiles,
} from "./BrowserSettingsRows";
import {
  SettingsAdvancedFooter,
  SettingsPageContainer,
  SettingsSection,
  SettingsUnavailableGroup,
} from "./settingsLayout";

/** Rows behind "Advanced ›": a settings-search jump to one opens the fold. */
export const BROWSER_ADVANCED_TARGET_IDS: ReadonlySet<string> = new Set([
  "browser-profiles",
  "browser-default-viewport",
  "browser-default-zoom",
  "browser-default-appearance",
  "browser-recording-frame-rate",
  "browser-auto-show-floating-preview",
]);

/**
 * Settings > Browser (Settings-Browser.dc.html): import, where chat links
 * open, search engine, default profile and downloads folder up top; profile
 * management and the preview defaults (viewport, zoom, appearance, recording,
 * floating preview) behind "Advanced ›"; "Clear browsing data" on the right
 * of the footer.
 *
 * Not built yet, so not shown: "Default browser" (registering the app as the
 * OS browser needs packaging work, GAPS K9) and the Extensions section
 * (needs extension loading in Electron, GAPS K8).
 */
export function BrowserSettingsPanel() {
  // Everything here is client-local and only the desktop app has the
  // in-app browser, so the web build shows the rows disabled.
  const disabled = !isElectron;
  const profiles = useBrowserProfiles(disabled);
  const hash = useLocation({ select: (location) => location.hash });
  const [advancedOpen, setAdvancedOpen] = useState(() => BROWSER_ADVANCED_TARGET_IDS.has(hash));
  const [lastHash, setLastHash] = useState(hash);
  if (lastHash !== hash) {
    setLastHash(hash);
    if (BROWSER_ADVANCED_TARGET_IDS.has(hash)) setAdvancedOpen(true);
  }

  const mainRows = (
    <>
      <BrowserImportRow profiles={profiles} />
      <BrowserLinkTargetSetting disabled={disabled} />
      <BrowserSearchEngineRow disabled={disabled} />
      <BrowserSearchSuggestionsRow disabled={disabled} />
      <BrowserDefaultProfileRow profiles={profiles} />
      <BrowserDownloadsFolderRow disabled={disabled} />
    </>
  );
  const advancedRows = (
    <>
      <BrowserProfilesRow profiles={profiles} />
      <BrowserViewportSetting disabled={disabled} />
      <BrowserZoomSetting disabled={disabled} />
      <BrowserAppearanceSetting disabled={disabled} />
      <BrowserRecordingFrameRateSetting disabled={disabled} />
      <BrowserAutoShowFloatingPreviewSetting disabled={disabled} />
    </>
  );

  return (
    <SettingsPageContainer>
      <SettingsSection id="browser" title="Browser" hideTitle topRule={false}>
        {disabled ? (
          <SettingsUnavailableGroup message="Only available in the desktop app.">
            {mainRows}
          </SettingsUnavailableGroup>
        ) : (
          mainRows
        )}
      </SettingsSection>
      <SettingsAdvancedFooter
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
        trailing={<BrowserClearDataButton profiles={profiles} />}
      >
        <SettingsSection id="browser-advanced" title="Advanced" hideTitle topRule={false}>
          {advancedRows}
        </SettingsSection>
      </SettingsAdvancedFooter>
    </SettingsPageContainer>
  );
}
