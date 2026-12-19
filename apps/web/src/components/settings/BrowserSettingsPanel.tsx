import { useNavigate } from "@tanstack/react-router";

import { SettingsPillButton } from "./SettingsControls";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * Settings > Browser (Settings-Browser.dc.html). A stub until the browser
 * rows move here from Integrations (package K7); it points at them meanwhile.
 */
export function BrowserSettingsPanel() {
  const navigate = useNavigate();
  return (
    <SettingsPageContainer>
      <SettingsSection title="Browser" hideTitle>
        <SettingsRow
          title="Browser settings"
          description="Profiles, links from chats and preview defaults are on Integrations for now."
          control={
            <SettingsPillButton
              onClick={() =>
                void navigate({
                  to: "/settings/integrations",
                  hash: "browser",
                  hashScrollIntoView: false,
                  state: { settingsTargetHighlight: true },
                })
              }
            >
              Open
            </SettingsPillButton>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
