import { makeFinding } from './kinds';
import type { Finding } from './types';

/** Longest file name that is checked, in UTF-16 units (the usual file system limit). A longer name is reported, not checked. */
export const MAX_ATTACHMENT_NAME_UNITS = 255;

/** Executable and script types on macOS and elsewhere; html, htm and svg can run script in a browser. */
const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
    'app', 'command', 'pkg', 'dmg', 'sh', 'scpt', 'jar', 'js', 'vbs', 'exe', 'scr', 'bat', 'ps1', 'lnk', 'iso', 'html', 'htm', 'svg'
]);
const MACRO_EXTENSIONS: ReadonlySet<string> = new Set(['docm', 'xlsm', 'pptm']);
const ARCHIVE_EXTENSIONS: ReadonlySet<string> = new Set(['zip', 'rar', '7z', 'tar', 'gz']);
/** Files that are a link: opening one (a double-click) opens the address inside. */
const LINK_FILE_EXTENSIONS: ReadonlySet<string> = new Set(['webloc', 'url', 'inetloc']);

const OCTET_STREAM = 'application/octet-stream';

/** Declared types that are plainly active, whatever the name says: programs, scripts, disk images and pages that run script. */
const ACTIVE_TYPES: ReadonlySet<string> = new Set([
    'application/x-sh', 'application/x-shellscript', 'application/x-msdownload', 'application/x-apple-diskimage',
    'application/java-archive', 'text/html', 'image/svg+xml'
]);
const LINK_FILE_TYPES: ReadonlySet<string> = new Set(['application/x-apple-webloc']);

/** Media types that fit an extension. A small table of common pairs; an extension not listed is never a mismatch. */
const MEDIA_TYPES: ReadonlyMap<string, readonly string[]> = new Map([
    ['pdf',  ['application/pdf']],
    ['png',  ['image/png']],
    ['jpg',  ['image/jpeg', 'image/pjpeg']],
    ['jpeg', ['image/jpeg', 'image/pjpeg']],
    ['gif',  ['image/gif']],
    ['txt',  ['text/plain']],
    ['csv',  ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain']],
    ['docx', ['application/vnd.openxmlformats-officedocument.wordprocessingml.document']],
    ['xlsx', ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']]
]);

const CAVEAT = "The name and type are both declared by the sender and were not verified against the file's bytes.";

/** Every reason is a fixed sentence: nothing the sender wrote is copied into a `why`; the name is the finding's evidence. */
const NAME_TOO_LONG = 'The file name is too long to check and was not checked.';
const DOUBLE_EXTENSION = 'The name has two extensions and ends in an executable or script type, a way to make a program look like a document.';
const TRAILING_SPACE_OR_DOT = 'The name ends with a space or a dot, which some systems strip so that the real extension is hidden.';
const ACTIVE_TYPE = 'Its declared type is one that can run code or active content when opened.';
const LINK_FILE = 'It is a link file, which opens a link when double-clicked.';

/**
 * Invisible characters, but not the whitespace controls (tab, newline, ...): a trailing tab is a
 * trailing space. The whitespace controls are the range tab to carriage return (tab, newline,
 * vertical tab, form feed, carriage return): Stryker mutates a `\v` escape into `\V`, which a regex
 * with the `u` flag rejects, and that fails its dry run.
 */
// eslint-disable-next-line regexp/no-obscure-range -- the range is deliberate: writing the vertical tab as `\v` breaks Stryker's dry run and `\u{B}` fails regexp/control-character-escape.
const INVISIBLE_NOT_WHITESPACE = /(?![\t-\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const ANY_INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const TRAILING_CHARACTER = /[\s.]/u;
const ENDS_WITH_SPACE_OR_DOT = /[\s.]$/u;

/**
 * Drop trailing whitespace and dots with a loop: a regex like `[\s.]+$` is quadratic on a long run
 * of them. `charAt` gives '' before the start of the name, which is not a trailing character, so
 * the loop ends there.
 */
function withoutTrailingSpaceAndDots(name: string): string {
    let end = name.length;
    while(TRAILING_CHARACTER.test(name.charAt(end - 1))) {
        end--;
    }
    return name.slice(0, end);
}

/** The media type alone: no parameters, no spaces, lower case. */
function mediaType(contentType: string): string {
    return contentType.split(';', 1).toString().trim().toLowerCase();
}

/**
 * NFKC, lower case, and no invisible characters except whitespace controls, so `INVOICE.PDF.` plus
 * a zero-width space plus `EXE` reads as `invoice.pdf.exe`, and a full-width dot or a hidden
 * character cannot hide a trailing dot.
 */
function foldedName(filename: string): string {
    return filename.normalize('NFKC').toLowerCase().replaceAll(INVISIBLE_NOT_WHITESPACE, '');
}

/**
 * The one reason a final extension gives, or undefined. The executable, macro, archive, link and
 * media-type tables share no extension, so an extension has at most one reason.
 */
function extensionReason(extension: string, hasInnerExtension: boolean, declared: string): string | undefined {
    if(EXECUTABLE_EXTENSIONS.has(extension)) {
        return hasInnerExtension ? DOUBLE_EXTENSION : `Its extension .${extension} is an executable or script type that can run code when opened.`;
    }
    if(MACRO_EXTENSIONS.has(extension)) {
        return `Its extension .${extension} is a macro-enabled Office format, which can run code when opened.`;
    }
    if(ARCHIVE_EXTENSIONS.has(extension)) {
        return `Its extension .${extension} is an archive format; archives can contain any file type.`;
    }
    if(LINK_FILE_EXTENSIONS.has(extension)) {
        return LINK_FILE;
    }
    const fits = MEDIA_TYPES.get(extension);
    if(fits && declared !== '' && declared !== OCTET_STREAM && !fits.includes(declared)) {
        return `The declared type does not fit its extension .${extension}.`;
    }
    return undefined;
}

/** Reasons that come from the name (and, for a mismatch, the declared type), for a name of at most 255 units. */
function nameReasons(filename: string, declared: string): string[] {
    const view = foldedName(filename);
    const base = withoutTrailingSpaceAndDots(view).replaceAll(ANY_INVISIBLE, '');
    const lastDot = base.lastIndexOf('.');
    // Stryker disable next-line StringLiteral: no extension table holds '' and none holds any other text this could become, so a name without a dot gets no extension reason whatever this string is.
    const extension = lastDot === -1 ? '' : base.slice(lastDot + 1);
    const stem = base.slice(0, lastDot);
    const innerExtension = stem.slice(stem.lastIndexOf('.') + 1);
    const hasInnerExtension = stem.includes('.') && innerExtension !== '';

    return [
        extensionReason(extension, hasInnerExtension, declared),
        ENDS_WITH_SPACE_OR_DOT.test(view) ? TRAILING_SPACE_OR_DOT : undefined
    ].filter(reason => reason !== undefined);
}

/**
 * Check one attachment's declared name and type. At most one finding per attachment, listing every
 * reason. Nothing here looks inside the file: the sender declares both name and type. A name over
 * 255 UTF-16 units is not normalised or read (a long run of combining marks makes that quadratic):
 * the finding says so, and its evidence is the first 255 units.
 */
export function findAttachmentFindings(attachment: { filename: string, contentType: string }): Finding[] {
    const { filename, contentType } = attachment;
    const declared = mediaType(contentType);
    const tooLong = filename.length > MAX_ATTACHMENT_NAME_UNITS;

    const reasons = tooLong ? [NAME_TOO_LONG] : nameReasons(filename, declared);
    if(ACTIVE_TYPES.has(declared)) {
        reasons.push(ACTIVE_TYPE);
    }
    if(LINK_FILE_TYPES.has(declared)) {
        reasons.push(LINK_FILE);
    }

    if(reasons.length === 0) {
        return [];
    }
    return [makeFinding({
        kind:      'attachment',
        field:     'attachment',
        why:       `${[...new Set(reasons)].join(' ')} ${CAVEAT}`,
        heuristic: false,
        evidence:  filename.slice(0, MAX_ATTACHMENT_NAME_UNITS)
    })];
}
