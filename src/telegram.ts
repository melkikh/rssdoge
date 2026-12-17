export class Telegram {
  private chatID: string;
  private token: string;

  constructor(props: { token: string; chatID: string }) {
    this.chatID = props.chatID;
    this.token = props.token;
  }

  /** Returns the message id, or null if Telegram did not report one. */
  async sendMessage(message: string, opts?: { disablePreview?: boolean }): Promise<number | null> {
    const data = {
      chat_id: this.chatID,
      text: message,
      parse_mode: "html",
      ...(opts?.disablePreview ? { link_preview_options: { is_disabled: true } } : {}),
    };
    const response = await fetch(
      `https://api.telegram.org/bot${this.token}/sendMessage`,
      {
        method: "post",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(data),
      },
    );
    if (response.status !== 200) {
      const errText = await response.text();
      throw new Error(`Failed to sent message to Telegram: ${errText}`);
    }
    const body: any = await response.json().catch(() => null);
    const id = body?.result?.message_id;
    return Number.isSafeInteger(id) ? id : null;
  }
}
