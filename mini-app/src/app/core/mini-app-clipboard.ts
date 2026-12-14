import { inject, Injectable } from "@angular/core";
import { MatSnackBar } from "@angular/material/snack-bar";

@Injectable({ providedIn: "root" })
export class MiniAppClipboard {
  private readonly snackBar = inject(MatSnackBar);

  async copy(text: string, success: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      this.snackBar.open("Não foi possível copiar. Usa a opção Copiar do dispositivo.", "", { duration: 5000 });
      return false;
    }
    this.snackBar.open(success, "", { duration: 3000 });
    return true;
  }
}
