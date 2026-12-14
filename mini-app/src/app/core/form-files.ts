import { emptyFile, uploadLimitBytes, uploadTooLarge } from "@mini-app/contracts";

export function selectedFile(input: HTMLInputElement): File | undefined {
  const file = input.files?.[0];
  if (file && (file.size === 0 || file.size > uploadLimitBytes)) {
    input.setCustomValidity(file.size ? uploadTooLarge : emptyFile);
    input.reportValidity();
    return;
  }
  input.setCustomValidity("");
  return file;
}

export function tomorrowInLisbon(): string {
  const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  const date = new Date(today + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
