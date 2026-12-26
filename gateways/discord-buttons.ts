import type { ActionRowBuilder, ButtonBuilder } from 'discord.js'
import type { ButtonDef, OutboundFile } from './gateway.js'

export type Discord = typeof import('discord.js')

/** One row of Discord buttons: every message, DM and click answer that carries buttons builds them here. */
export function buttonRow(buttons: ButtonDef[], discord: Discord): ActionRowBuilder<ButtonBuilder> {
  return new discord.ActionRowBuilder<ButtonBuilder>().addComponents(
    ...buttons.map(b => {
      const btn = new discord.ButtonBuilder()
        .setCustomId(b.id)
        .setLabel(b.label)
        .setStyle(b.style === 'success' ? discord.ButtonStyle.Success : b.style === 'danger' ? discord.ButtonStyle.Danger : discord.ButtonStyle.Secondary)
      if (b.emoji) btn.setEmoji({ name: b.emoji })
      return btn
    }),
  )
}

/** One DM as discord.js sends it: its text, with the buttons and the file on that same message. */
export const dmPayload = (text: string, buttons: ButtonDef[] | undefined, file: OutboundFile | undefined, discord: Discord): Record<string, unknown> => ({
  content: text,
  ...(buttons?.length && { components: [buttonRow(buttons, discord)] }),
  ...(file && { files: [{ name: file.name, attachment: file.data }] }),
})
