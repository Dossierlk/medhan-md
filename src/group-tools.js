import fs from "node:fs/promises";
import path from "node:path";

const DATA_DIR = path.resolve("data");
const SETTINGS_FILE = path.join(DATA_DIR, "group-settings.json");
const tagCooldowns = new Map();

async function readStore() {
  try {
    return JSON.parse(await fs.readFile(SETTINGS_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return { groups: {}, warnings: {} };
  }
}

async function writeStore(store) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temporary = SETTINGS_FILE + ".tmp";
  await fs.writeFile(temporary, JSON.stringify(store, null, 2), "utf8");
  await fs.rename(temporary, SETTINGS_FILE);
}

function isGroup(jid) {
  return typeof jid === "string" && jid.endsWith("@g.us");
}

function normalizeJid(jid = "") {
  return jid.replace(/:\d+@/, "@");
}

async function getGroupRoles(sock, groupJid, senderJid) {
  const metadata = await sock.groupMetadata(groupJid);
  const participants = metadata.participants || [];
  const sender = normalizeJid(senderJid);
  const bot = normalizeJid(sock.user?.id || "");
  const find = jid => participants.find(p => normalizeJid(p.id) === jid);
  const senderEntry = find(sender);
  const botEntry = find(bot);
  return {
    metadata,
    participants,
    senderIsAdmin: Boolean(senderEntry?.admin),
    botIsAdmin: Boolean(botEntry?.admin)
  };
}

function getTargets(message) {
  const context = message.message?.extendedTextMessage?.contextInfo || {};
  const mentioned = Array.isArray(context.mentionedJid) ? context.mentionedJid : [];
  const replied = context.participant ? [context.participant] : [];
  return [...new Set((mentioned.length ? mentioned : replied).map(normalizeJid))];
}

async function reply(sock, jid, message, text, extra = {}) {
  return sock.sendMessage(jid, { text, ...extra }, { quoted: message });
}

async function requireGroupAdmin(sock, jid, sender, message) {
  if (!isGroup(jid)) {
    await reply(sock, jid, message, "This command can only be used in a WhatsApp group.");
    return null;
  }
  let roles;
  try {
    roles = await getGroupRoles(sock, jid, sender);
  } catch {
    await reply(sock, jid, message, "I couldn't read this group's admin information. Please try again.");
    return null;
  }
  if (!roles.senderIsAdmin) {
    await reply(sock, jid, message, "Only group admins can use this command.");
    return null;
  }
  if (!roles.botIsAdmin) {
    await reply(sock, jid, message, "Please make MEDHAN-MD a group admin first.");
    return null;
  }
  return roles;
}

export async function handleGroupCommand(sock, message, name, argument) {
  const jid = message.key.remoteJid;
  const sender = message.key.participant || jid;
  const groupCommands = new Set([
    "tagall", "admins", "groupinfo", "mute", "unmute",
    "kick", "promote", "demote", "warn", "warnings", "antilink"
  ]);
  if (!groupCommands.has(name)) return false;

  if (!isGroup(jid)) {
    await reply(sock, jid, message, "This command can only be used in a WhatsApp group.");
    return true;
  }

  if (name === "groupinfo") {
    const metadata = await sock.groupMetadata(jid);
    const admins = (metadata.participants || []).filter(p => p.admin).length;
    await reply(sock, jid, message,
      "GROUP INFORMATION\n\n" +
      "Name: " + (metadata.subject || "Unknown") + "\n" +
      "Members: " + (metadata.participants?.length || 0) + "\n" +
      "Admins: " + admins + "\n" +
      "Created: " + (metadata.creation ? new Date(metadata.creation * 1000).toLocaleDateString() : "Unavailable")
    );
    return true;
  }

  if (name === "admins") {
    const metadata = await sock.groupMetadata(jid);
    const admins = (metadata.participants || []).filter(p => p.admin);
    const mentions = admins.map(p => p.id);
    const lines = admins.map((p, i) => (i + 1) + ". @" + p.id.split("@")[0]);
    await reply(sock, jid, message, "GROUP ADMINS\n\n" + (lines.join("\n") || "No admins found."), { mentions });
    return true;
  }

  if (name === "antilink") {
    const roles = await requireGroupAdmin(sock, jid, sender, message);
    if (!roles) return true;
    const action = argument.toLowerCase().trim();
    const store = await readStore();
    store.groups[jid] ||= {};
    if (action === "on") {
      store.groups[jid].antilink = true;
      await writeStore(store);
      await reply(sock, jid, message, "Anti-link protection is now ON. Regular members' link messages will be removed when possible.");
    } else if (action === "off") {
      store.groups[jid].antilink = false;
      await writeStore(store);
      await reply(sock, jid, message, "Anti-link protection is now OFF.");
    } else {
      await reply(sock, jid, message, "Anti-link settings\n.antilink on\n.antilink off");
    }
    return true;
  }

  if (name === "warnings") {
    const targets = getTargets(message);
    if (!targets.length) {
      await reply(sock, jid, message, "Reply to a member's message or mention them. Usage: .warnings @member");
      return true;
    }
    const store = await readStore();
    const count = store.warnings[jid]?.[targets[0]] || 0;
    await reply(sock, jid, message, "Warnings for @" + targets[0].split("@")[0] + ": " + count, { mentions: [targets[0]] });
    return true;
  }

  if (name === "tagall") {
    const roles = await requireGroupAdmin(sock, jid, sender, message);
    if (!roles) return true;
    const now = Date.now();
    const last = tagCooldowns.get(jid) || 0;
    if (now - last < 60000) {
      await reply(sock, jid, message, "Please wait before using .tagall again.");
      return true;
    }
    const members = roles.participants;
    if (members.length > 256) {
      await reply(sock, jid, message, "This group is too large for a single tag-all message. Use .admins or mention selected members instead.");
      return true;
    }
    tagCooldowns.set(jid, now);
    const mentions = members.map(p => p.id);
    const lines = members.map(p => "@" + p.id.split("@")[0]);
    await reply(sock, jid, message, "GROUP ANNOUNCEMENT\n\n" + lines.join("\n"), { mentions });
    return true;
  }

  if (name === "mute" || name === "unmute") {
    const roles = await requireGroupAdmin(sock, jid, sender, message);
    if (!roles) return true;
    await sock.groupSettingUpdate(jid, name === "mute" ? "announcement" : "not_announcement");
    await reply(sock, jid, message, name === "mute"
      ? "Group muted. Only admins can send messages now."
      : "Group unmuted. All members can send messages now.");
    return true;
  }

  if (["kick", "promote", "demote", "warn"].includes(name)) {
    const roles = await requireGroupAdmin(sock, jid, sender, message);
    if (!roles) return true;
    const targets = getTargets(message);
    if (!targets.length) {
      await reply(sock, jid, message, "Mention a member or reply to their message. Example: ." + name + " @member");
      return true;
    }
    const botJid = normalizeJid(sock.user?.id || "");
    if (targets.some(target => target === botJid)) {
      await reply(sock, jid, message, "That action cannot target the bot account.");
      return true;
    }
    const protectedTargets = targets.filter(target => {
      const participant = roles.participants.find(p => normalizeJid(p.id) === target);
      return participant?.admin === "superadmin";
    });
    if (protectedTargets.length) {
      await reply(sock, jid, message, "The group owner cannot be targeted by this command.");
      return true;
    }

    if (name === "warn") {
      const store = await readStore();
      store.warnings[jid] ||= {};
      const target = targets[0];
      store.warnings[jid][target] = (store.warnings[jid][target] || 0) + 1;
      await writeStore(store);
      await reply(sock, jid, message,
        "Warning issued to @" + target.split("@")[0] +
        ". Total warnings: " + store.warnings[jid][target] +
        "\nWarnings do not automatically remove members.",
        { mentions: [target, sender] }
      );
      return true;
    }

    const action = name === "kick" ? "remove" : name;
    await sock.groupParticipantsUpdate(jid, targets, action);
    await reply(sock, jid, message,
      name === "kick" ? "Selected member(s) removed." :
      name === "promote" ? "Selected member(s) promoted to admin." :
      "Selected member(s) demoted from admin.",
      { mentions: targets }
    );
    return true;
  }

  return false;
}

export async function handleGroupModeration(sock, message, text) {
  const jid = message.key.remoteJid;
  if (!isGroup(jid) || message.key.fromMe || !text) return false;
  const sender = normalizeJid(message.key.participant || "");
  const store = await readStore();
  if (!store.groups[jid]?.antilink) return false;

  const urlPattern = /(?:https?:\/\/|www\.)\S+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?/i;
  if (!urlPattern.test(text)) return false;

  try {
    const roles = await getGroupRoles(sock, jid, sender);
    const senderEntry = roles.participants.find(p => normalizeJid(p.id) === sender);
    if (senderEntry?.admin) return false;
    if (!roles.botIsAdmin) return false;
    await sock.sendMessage(jid, {
      delete: {
        remoteJid: jid,
        fromMe: false,
        id: message.key.id,
        participant: message.key.participant || sender
      }
    });
    await sock.sendMessage(jid, {
      text: "Link removed: anti-link protection is enabled in this group."
    });
    return true;
  } catch {
    return false;
  }
}
