import { runBackup } from "./backup.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} не задан — копии баз должны лежать вне сервера`);
  }
  return value;
}

async function main(): Promise<void> {
  const dbPath = required("PULT_DB_PATH");
  const backupDir = required("PULT_BACKUP_DIR");
  const result = await runBackup({ dbPath, backupDir });
  console.log(
    `pult-backup: копий ${result.count}, баз ${result.databases.length}, удалено старых ${result.removed.length}, файл ${result.file.split("/").pop()}`,
  );
}

main().catch((error) => {
  console.error(`pult-backup: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
