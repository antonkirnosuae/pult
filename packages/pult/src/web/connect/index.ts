// TAS-1389: общий вход деталей подключения ИИ для экранов Пульта.
export {
  CONNECT_PROGRAMS,
  DEFAULT_CONNECT_PROGRAM,
  KEY_ONCE_NOTE,
  READY_PHRASE,
  READY_PHRASE_HEADING,
  buildMcpCommand,
  commandHeading,
  isConnectProgram,
  mcpEndpoint,
  programInfo,
  programLabel,
  type ConnectProgram,
  type ConnectProgramInfo,
} from "./commands";
export { CopyBlock, type CopyBlockProps } from "./CopyBlock";
export { ProgramPicker } from "./ProgramPicker";
export {
  McpKeyError,
  createMcpKey,
  listMcpKeys,
  mcpKeyErrorMessage,
  publicMcpKey,
  revokeMcpKey,
  type CreatedMcpKey,
  type McpKey,
  type McpKeyAccess,
  type PultRequest,
} from "./mcpKeys";
