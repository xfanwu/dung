'use strict';

/**
 * What an AI agent can do with Dung, as the agent sees it. The work itself is
 * in src/main/agent-actions.js, inside the app.
 *
 * Kept narrow on purpose: an agent can be misled by a web page it reads, so
 * nothing here overwrites or deletes a finished file or changes a setting
 * other than the speed limit.
 */

const INSTRUCTIONS = [
  'Dung downloads files on this computer: direct links of any type, Hugging Face files, magnet links and torrents,',
  'and videos from X, TikTok, Instagram, Pinterest, Bilibili, Vimeo and similar sites (not YouTube).',
  'Prefer it to curl or wget for large files: it resumes, downloads in parallel and continues after this session ends.',
  'Call download, then wait_for_downloads until everything is finished; the result has the path of each file.',
  'The user sees the same list in the Dung window.',
].join(' ');

const ids = {
  type: 'array',
  items: { type: 'string' },
  minItems: 1,
  description: 'Download ids, from download or list_downloads.',
};

const byId = (name, title, description, annotations) => ({
  name,
  title,
  description,
  inputSchema: { type: 'object', properties: { ids }, required: ['ids'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, ...annotations },
});

const TOOLS = [
  {
    name: 'download',
    title: 'Download files',
    description:
      'Start downloading one or more links. Returns at once with an id for each download; use wait_for_downloads to get the finished files. ' +
      'Existing files are never overwritten: if the name is taken, the new file is saved next to it as "name (1)". A torrent gets a folder of its own.',
    inputSchema: {
      type: 'object',
      properties: {
        links: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 50,
          description: 'https://, magnet: or thunder:// links. For a web page, use the link of the file itself, except on the video sites Dung knows.',
        },
        folder: {
          type: 'string',
          description:
            'Where to save, as a full path or starting with ~/. Created if missing. Leave out to use the user’s download folder. ' +
            'Must be inside the home folder or on another drive, not in a hidden or system folder.',
        },
        again: {
          type: 'boolean',
          description: 'Download a second copy of a file the user already has. Without it, Dung returns the path of the existing file.',
        },
        video: {
          type: 'boolean',
          description: 'The links are web pages with a video on them, on a site Dung does not know. Adds video support (about 35 MB, once) and tries.',
        },
      },
      required: ['links'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'list_downloads',
    title: 'List downloads',
    description: 'Every running, paused and failed download with its progress, and the most recent finished ones with their paths.',
    inputSchema: {
      type: 'object',
      properties: {
        finished: { type: 'integer', minimum: 0, maximum: 100, description: 'How many finished downloads to include. Default 10.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'wait_for_downloads',
    title: 'Wait for downloads',
    description:
      'Wait until downloads finish, fail or are paused, and return their status and file paths. ' +
      'Answers after timeout_seconds even if they are still going (done: false); then simply call it again.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { ...ids, description: 'Which downloads. Leave out to wait for everything that is running.' },
        timeout_seconds: {
          type: 'integer',
          minimum: 1,
          maximum: 1500,
          description: 'Default 45. Many clients give up on a tool call after 60 seconds, so only raise it if yours allows more.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  byId('pause_download', 'Pause downloads', 'Pause running downloads. Videos from video sites can’t be paused.', { idempotentHint: true }),
  byId('resume_download', 'Resume downloads', 'Continue paused downloads where they stopped.', { idempotentHint: true }),
  byId(
    'cancel_download',
    'Cancel downloads',
    'Stop unfinished downloads and move their partial files to the Trash. Finished files are never touched.',
    { destructiveHint: true, idempotentHint: true }
  ),
  byId('retry_download', 'Retry failed downloads', 'Try failed downloads again, continuing from the part already saved. Ids stay the same.', { openWorldHint: true }),
  {
    name: 'set_speed_limit',
    title: 'Set the speed limit',
    description:
      'Limit the total download speed, for the user’s whole Dung and until it is changed again. ' +
      'Returns the previous limit so it can be put back. Does not apply to videos from video sites.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'string', description: 'Per second: "500K", "5M", or "0" for no limit.' },
      },
      required: ['limit'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

module.exports = { INSTRUCTIONS, TOOLS };
