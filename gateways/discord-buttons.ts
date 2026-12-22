import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js'
import type { ButtonDef, OutboundFile } from './gateway.js'

/** One row of Discord buttons: every message, DM and click answer that carries buttons builds them here. */
export function buttonRow(buttons: ButtonDef[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...buttons.map(b => {
      const btn = new ButtonBuilder()
        .setCustomId(b.id)
        .setLabel(b.label)
        .setStyle(b.style === 'success' ? ButtonStyle.Success : b.style === 'danger' ? ButtonStyle.Danger : ButtonStyle.Secondary)
      if (b.emoji) btn.setEmoji({ name: b.emoji })
      return btn
    }),
  )
}

/** One DM as discord.js sends it: its text, with the buttons and the file on that same message. */
export const dmPayload = (text: string, buttons?: ButtonDef[], file?: OutboundFile): Record<string, unknown> => ({
  content: text,
  ...(buttons?.length && { components: [buttonRow(buttons)] }),
  ...(file && { files: [{ name: file.name, attachment: file.data }] }),
})
