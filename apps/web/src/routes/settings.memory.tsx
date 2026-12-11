import { createFileRoute } from "@tanstack/react-router";
import { MemoryInboxSettingsPanel } from "../components/settings/MemoryInboxSettings";

export const Route = createFileRoute("/settings/memory")({ component: MemoryInboxSettingsPanel });
