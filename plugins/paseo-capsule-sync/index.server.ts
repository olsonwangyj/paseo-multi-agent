import type { PluginServerContext } from "@getpaseo/plugin/server";
import { settingsDef } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(settingsDef);
  return () => {};
}
