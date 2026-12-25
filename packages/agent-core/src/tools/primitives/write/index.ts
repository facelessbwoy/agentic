import type { AgentTool, ToolExecutionResult } from '../../../types/tools.js';
import { checkReadFileGuard, recordFileState, safeStatFile } from '../statePath.js';
import { WRITE_TOOL_NAME, WRITE_TOOL_PROMPT } from './prompt.js';
import { writeToolSchema, type WriteToolInput } from './schema.js';

export interface WriteToolOutput {
  readonly path: string;
  readonly bytesWritten: number;
  readonly lineCount: number;
}

export const writeTool: AgentTool<WriteToolInput, WriteToolOutput> = {
  name: WRITE_TOOL_NAME,
  description: WRITE_TOOL_PROMPT,
  inputSchema: writeToolSchema,
  isReadOnly: false,
  isConcurrencySafe: () => false,

  async execute(input, context): Promise<ToolExecutionResult<WriteToolOutput>> {
    const stat = await safeStatFile(context.env, input.path);
    if (stat?.isDirectory) {
      return {
        content: `Cannot write to "${input.path}": path is a directory.`,
        isError: true,
      };
    }

    if (stat?.exists) {
      const guardError = checkReadFileGuard(
        context.readFileState,
        context.env,
        input.path,
        stat,
      );
      if (guardError) {
        return {
          content: guardError,
          isError: true,
        };
      }
    }

    await context.env.writeFile(input.path, input.content);
    const afterStat = await safeStatFile(context.env, input.path);
    recordFileState(context.readFileState, context.env, input.path, {
      mtimeMs: afterStat?.mtimeMs,
      isPartial: false,
    });

    const bytesWritten = Buffer.byteLength(input.content, 'utf8');
    const lineCount = input.content.length === 0 ? 0 : input.content.split(/\r?\n/).length;

    return {
      content: `Wrote ${bytesWritten} bytes (${lineCount} lines) to "${input.path}".`,
      data: {
        path: input.path,
        bytesWritten,
        lineCount,
      },
    };
  },
};

export { WRITE_TOOL_NAME, WRITE_TOOL_PROMPT, writeToolSchema };
export type { WriteToolInput };
