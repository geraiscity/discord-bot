import { ChannelType, PermissionFlagsBits, type Guild } from "discord.js";
import type { VoiceConnection } from "@discordjs/voice";

export function silentOptions(guild: Guild, channelId: string) {
  const channel = guild.channels.cache.get(channelId);
  if (channel?.type !== ChannelType.GuildVoice || channel.guildId !== guild.id)
    throw new Error("VOICE_CHANNEL_ID deve apontar para um canal de voz comum do servidor.");
  const bot = guild.members.me;
  if (!bot || !channel.permissionsFor(bot).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) || !channel.joinable)
    throw new Error("Confira o limite da sala e as permissões Ver canal e Conectar.");
  return { guildId: guild.id, channelId, adapterCreator: guild.voiceAdapterCreator, selfMute: true, selfDeaf: true };
}

export function startVoicePresence(guild: Guild, id?: string): () => void {
  const channelId = id?.trim() ?? "";
  if (!channelId) return () => {};
  let stopped = false;
  let connection: VoiceConnection | undefined;
  let timer: NodeJS.Timeout | undefined;
  function stop() {
    stopped = true;
    clearTimeout(timer);
    if (connection && connection.state.status !== "destroyed") connection.destroy();
  }
  async function connect() {
    const { joinVoiceChannel, VoiceConnectionStatus: status } = await import("@discordjs/voice");
    if (stopped) return;
    const call = connection = joinVoiceChannel(silentOptions(guild, channelId));
    call.on("error", error => console.warn("[VOZ]", error.message));
    function monitor() {
      clearTimeout(timer);
      if (stopped || call.state.status === status.Destroyed) return;
      if (call.state.status === status.Ready) {
        console.log("[VOZ] Conectado com microfone e áudio desativados.");
        return;
      }
      // Give the library time to recover from network changes, without forcing re-entry after a kick.
      timer = setTimeout(() => {
        console.warn("[VOZ] Conexão indisponível. Confira a sala e reinicie para tentar novamente.");
        stop();
      }, 30000).unref();
    }
    call.on("stateChange", (previous, next) => {
      if (previous.status !== next.status) monitor();
    });
    monitor();
  }
  void connect().catch(error => {
    console.warn("[VOZ] Presença desativada:", error.message);
    stop();
  });
  return stop;
}
