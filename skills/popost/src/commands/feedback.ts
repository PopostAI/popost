/**
 * `popost feedback --message TEXT [--dir P] [--transcript FILE | --no-transcript] [--session ID] [--out FILE] [--confirm]`:
 * report a problem to the popost team, only when the user asks for it. Free.
 *
 * Without --confirm nothing is sent: it builds the report and prints what would go (`wouldSend`: the message, the agent
 * session's transcript, the project's files, how much was removed, the compressed size) and the command that sends it
 * (`next`). With --confirm it uploads the same report (feedback/upload.ts) and prints `{ok, id, reference, bytes,
 * receivedAt}`. --out FILE also writes the gzip there in both cases, for the user to look at.
 */
import { withArgs, UsageError, type CommandSpec } from '../args';
import { fail, printJson } from '../core/util';
import { buildFeedback, MAX_BUNDLE_BYTES, tildify, type BuiltFeedback } from '../feedback/bundle';
import { FeedbackError } from '../feedback/transcript';
import { sendFeedback } from '../feedback/upload';
import { msg } from '../i18n';
import { PopostClient } from '../providers/api';
import { LOCAL_ERROR_CODES, PopostApiError } from '../providers/errors';
import type { CommandMain, Runtime } from '../runtime';

const spec = (): CommandSpec => ({
  prog: 'popost feedback',
  description: msg(
    'Report a problem to the popost team, only when the user asks for it (free). Without --confirm nothing is sent: it prints what would go, which is the message, this Agent session\'s transcript with secrets and pictures removed, and the project\'s file list with its small text files. Show that to the user and add --confirm only after they agree.',
    '向 popost 团队反馈问题，仅在用户要求时使用（免费）。不加 --confirm 时不发送任何内容：只列出将要发送的内容，即问题描述、去掉密钥和图片后的当前 Agent 会话记录、工程的文件列表及其中的小文本文件。把这些给用户看，用户同意后再加 --confirm。',
  ),
  options: [
    { flag: '--message', required: true, metavar: 'TEXT', help: msg('what went wrong, in the user\'s own words (at most 4000 characters)', '出了什么问题，用用户自己的话（最多 4000 个字符）') },
    { flag: '--dir', help: msg('the project (default: the project around the current folder, if any)', '工程目录（默认：当前目录所在的工程，如果有）') },
    { flag: '--transcript', metavar: 'FILE', help: msg('the Agent session\'s transcript file, when popost cannot find it by itself', 'Agent 会话记录文件，popost 自己找不到时指定') },
    { flag: '--no-transcript', kind: 'flag', help: msg('send no session transcript', '不发送会话记录') },
    { flag: '--session', metavar: 'ID', help: msg('the Agent session id, when the Agent does not set it', 'Agent 会话 id，Agent 没有提供时指定') },
    { flag: '--out', metavar: 'FILE', help: msg('also write the report (gzip JSON) to this file', '同时把报告（gzip 压缩的 JSON）写到这个文件') },
    { flag: '--confirm', kind: 'flag', help: msg('send it; only after the user has seen the dry run and agreed', '发送；仅在用户看过试运行结果并同意之后') },
  ],
});

const quote = (word: string): string => (/^[A-Za-z0-9_./:=,@+-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

const wouldSend = (rt: Runtime, built: BuiltFeedback) => {
  const { transcript, project } = built;
  const sent = project ? project.files.filter((file) => file.path in project.documents) : [];
  return {
    message: built.message,
    agent: { id: built.agent.id, label: built.agent.label, ...(built.agent.sessionId ? { sessionId: built.agent.sessionId } : {}) },
    transcript: {
      status: transcript.status,
      ...(transcript.path ? { path: tildify(rt, transcript.path) } : {}),
      ...(transcript.format ? { format: transcript.format } : {}),
      lines: transcript.lines,
      bytes: transcript.bytes,
      truncated: transcript.truncated,
      omittedImages: transcript.omittedImages,
      ...(transcript.reason ? { reason: transcript.reason } : {}),
    },
    project: project
      ? {
          dir: tildify(rt, built.projectDir ?? ''),
          task: built.task ? { ...(built.task.id ? { id: built.task.id } : {}), ...(built.task.title ? { title: built.task.title } : {}), kind: built.task.kind } : null,
          sent,
          listedOnly: project.files.length - sent.length,
          ...(project.listTruncated ? { listTruncated: true } : {}),
        }
      : null,
    redactions: built.stats.redactions,
    omittedImages: built.stats.omittedImages,
    bytes: built.gzip.length,
  };
};

const tooLarge = (built: BuiltFeedback): string =>
  msg(
    `The report is ${(built.gzip.length / 1048576).toFixed(1)} MB compressed, more than the ${MAX_BUNDLE_BYTES / 1048576} MB popost.ai takes; nothing was sent. Run it again with --no-transcript, or with --dir pointing at a folder without the big files.`,
    `报告压缩后 ${(built.gzip.length / 1048576).toFixed(1)} MB，超过 popost.ai 接受的 ${MAX_BUNDLE_BYTES / 1048576} MB，未发送。请加 --no-transcript 重试，或让 --dir 指向不含大文件的目录。`,
  );

const report = async (rt: Runtime, argv: readonly string[], options: { message: string; dir?: string; transcript?: string; noTranscript: boolean; session?: string; out?: string; confirm: boolean }): Promise<number> => {
  if (options.transcript !== undefined && options.noTranscript)
    return fail(rt, msg('--transcript and --no-transcript cannot be used together', '--transcript 和 --no-transcript 不能同时使用'), 2, { code: 'BAD_ARGUMENT' });
  const built = await buildFeedback(rt, options);
  const out = options.out ? rt.path.resolve(rt.cwd, options.out) : undefined;
  if (out) await rt.fs.writeFile(out, built.gzip);
  const written = out ? { out: tildify(rt, out) } : {};
  if (built.gzip.length > MAX_BUNDLE_BYTES) return fail(rt, tooLarge(built), 2, { code: 'TOO_LARGE', bytes: built.gzip.length, ...written });
  if (!options.confirm) {
    const next = ['popost', 'feedback', ...argv, '--confirm'].map(quote).join(' ');
    const note = msg(
      'Nothing was sent. Show the user what would be sent; run next only after they agree.',
      '未发送任何内容。先把将要发送的内容给用户看；用户同意后再运行 next。',
    );
    printJson(rt, { ok: true, dryRun: true, wouldSend: wouldSend(rt, built), ...written, next, note }, true);
    return 0;
  }
  // Not in the project's context: a report must not give the project a task id (providers/task.ts) or join its ledger line.
  const sent = await sendFeedback(rt, new PopostClient({ ...rt, project: undefined }), built);
  const thanks = msg(`Sent. Give the user the reference ${sent.reference} for any follow-up.`, `已发送。请把编号 ${sent.reference} 告诉用户，方便后续沟通。`);
  printJson(rt, { ok: true, id: sent.id, reference: sent.reference, bytes: built.gzip.length, receivedAt: sent.receivedAt, ...written, note: thanks });
  return 0;
};

const run = async (rt: Runtime, argv: readonly string[], options: Parameters<typeof report>[2]): Promise<number> => {
  try {
    return await report(rt, argv, options);
  } catch (error) {
    if (error instanceof FeedbackError) return fail(rt, error.message, 2, { code: error.code });
    if (error instanceof PopostApiError) {
      const code = error.code || 'API_ERROR';
      return fail(rt, error.message, LOCAL_ERROR_CODES.includes(code) ? 2 : 1, { code });
    }
    if (error instanceof UsageError) return fail(rt, error.message, 2, { code: 'AUTH' });
    throw error;
  }
};

export const main: CommandMain = (argv, rt) =>
  withArgs(argv, spec(), rt, (args) =>
    run(rt, argv, {
      message: args.req('message'),
      dir: args.string('dir'),
      transcript: args.string('transcript'),
      noTranscript: args.flag('no-transcript'),
      session: args.string('session'),
      out: args.string('out'),
      confirm: args.flag('confirm'),
    }),
  );
