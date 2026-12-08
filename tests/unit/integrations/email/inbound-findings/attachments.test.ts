import { describe, test, expect } from 'bun:test';
import { findAttachmentFindings, MAX_ATTACHMENT_NAME_UNITS } from '@/integrations/email/inbound-findings/attachments';

const PDF = 'application/pdf';
const OCTET = 'application/octet-stream';
const CAVEAT = "The name and type are both declared by the sender and were not verified against the file's bytes.";

function whyOf(filename: string, contentType: string): string | undefined {
    return findAttachmentFindings({ filename, contentType })[0]?.why;
}

describe('findAttachmentFindings: shape', () => {
    test('an ordinary attachment has no findings', () => {
        expect(findAttachmentFindings({ filename: 'report.pdf', contentType: PDF })).toEqual([]);
    });

    test('a finding names the attachment as evidence and is not a heuristic', () => {
        const [finding, ...rest] = findAttachmentFindings({ filename: 'setup.exe', contentType: OCTET });
        expect(rest).toEqual([]);
        expect(finding).toStrictEqual({
            kind: 'attachment', label: 'suspicious attachment', why: finding.why, heuristic: false, field: 'attachment', evidence: 'setup.exe'
        });
    });

    test('says that name and type are declared by the sender and were not verified', () => {
        expect(whyOf('setup.exe', PDF)).toContain(CAVEAT);
    });

    test('a file with several problems is one finding that lists them all, in a fixed order', () => {
        const why = whyOf('invoice.pdf.exe ', 'text/plain');
        expect(findAttachmentFindings({ filename: 'invoice.pdf.exe ', contentType: 'text/plain' })).toHaveLength(1);
        expect(why).toMatch(/^[A-Z].*\.$/s);
        expect(why).toContain('two extensions');
        expect(why).toContain('ends with a space or a dot');
        expect(why!.indexOf('two extensions')).toBeLessThan(why!.indexOf('ends with a space or a dot'));
    });

    test('never throws on odd names', () => {
        expect(() => findAttachmentFindings({ filename: '', contentType: '' })).not.toThrow();
        expect(() => findAttachmentFindings({ filename: '\u{D800}.\u{200B}', contentType: ';;;' })).not.toThrow();
    });
});

describe('findAttachmentFindings: why is a fixed template', () => {
    test('a hostile inner extension is not copied into the explanation', () => {
        const why = whyOf('invoice.<b>evil</b>.exe', OCTET);
        expect(why).toBe(`The name has two extensions and ends in an executable or script type, a way to make a program look like a document. ${CAVEAT}`);
    });

    test('a hostile declared type is not copied into the explanation', () => {
        const why = whyOf('a.pdf', '<b>evil</b>/x');
        expect(why).toBe(`The declared type does not fit its extension .pdf. ${CAVEAT}`);
    });

    test('the extension named is one of the fixed ones, so a single extension reads as before', () => {
        expect(whyOf('setup.exe', OCTET)).toBe(`Its extension .exe is an executable or script type that can run code when opened. ${CAVEAT}`);
    });
});

describe('findAttachmentFindings: names that are too long to check', () => {
    test('255 units is checked, and 256 is not', () => {
        expect(MAX_ATTACHMENT_NAME_UNITS).toBe(255);
        expect(findAttachmentFindings({ filename: `${'a'.repeat(251)}.pdf`, contentType: PDF })).toEqual([]);
        expect(findAttachmentFindings({ filename: `${'a'.repeat(252)}.pdf`, contentType: PDF })).toHaveLength(1);
    });

    test('a 255-unit name is still checked: its executable extension is found', () => {
        expect(whyOf(`${'a'.repeat(252)}.sh`, OCTET)).toContain('.sh is an executable or script type');
    });

    test('a longer name is never clean: one finding says it was not checked, with the first 255 units as evidence', () => {
        const filename = `${'a'.repeat(252)}.pdf`;
        const [finding, ...rest] = findAttachmentFindings({ filename, contentType: PDF });
        expect(rest).toEqual([]);
        expect(finding).toStrictEqual({
            kind:      'attachment',
            label:     'suspicious attachment',
            why:       `The file name is too long to check and was not checked. ${CAVEAT}`,
            heuristic: false,
            field:     'attachment',
            evidence:  `${'a'.repeat(252)}.pd`
        });
    });

    test('a long run of reordering combining marks is not normalised', () => {
        const filename = `a${'\u{0315}'.repeat(150)}${'\u{0300}'.repeat(150)}.pdf`;
        expect(whyOf(filename, PDF)).toBe(`The file name is too long to check and was not checked. ${CAVEAT}`);
    });

    test('the name is not read at all: an executable extension past 255 units is not reported as one', () => {
        const why = whyOf(`${'a'.repeat(300)}.exe `, OCTET);
        expect(why).toBe(`The file name is too long to check and was not checked. ${CAVEAT}`);
    });

    test('the declared type is still checked for a long name', () => {
        const why = whyOf(`${'a'.repeat(300)}.pdf`, 'application/x-sh');
        expect(why).toBe(`The file name is too long to check and was not checked. Its declared type is one that can run code or active content when opened. ${CAVEAT}`);
    });
});

describe('findAttachmentFindings: executable and script types', () => {
    test.each(['app', 'command', 'pkg', 'dmg', 'sh', 'scpt', 'jar', 'js', 'vbs', 'exe', 'scr', 'bat', 'ps1', 'lnk', 'iso', 'html', 'htm', 'svg'])(
        'flags .%s', (extension) => {
            const why = whyOf(`file.${extension}`, OCTET);
            expect(why).toContain(`.${extension} is an executable or script type`);
            expect(why).not.toContain('two extensions');
        }
    );

    test('is case-insensitive', () => {
        expect(whyOf('SETUP.EXE', OCTET)).toContain('.exe is an executable or script type');
    });

    test('normalises full-width letters', () => {
        expect(whyOf('setup.\u{FF45}\u{FF58}\u{FF45}', OCTET)).toContain('.exe is an executable or script type');
    });

    test('ignores invisible characters inside the extension', () => {
        expect(whyOf('setup.e\u{200B}xe', OCTET)).toContain('.exe is an executable or script type');
    });

    test('ignores a tab inside the extension', () => {
        expect(whyOf('setup.e\txe', OCTET)).toContain('.exe is an executable or script type');
    });

    test('only the last extension counts', () => {
        expect(findAttachmentFindings({ filename: 'script.sh.txt', contentType: 'text/plain' })).toEqual([]);
    });

    test('a name with no dot has no extension', () => {
        expect(findAttachmentFindings({ filename: 'exe', contentType: OCTET })).toEqual([]);
    });

    test('a leading dot starts an extension', () => {
        expect(whyOf('.exe', OCTET)).toContain('.exe is an executable');
    });

    test.each(['jpg', 'pdf', 'txt', 'docx', 'xlsx', 'png', 'ex', 'exee'])('does not flag .%s', (extension) => {
        expect(findAttachmentFindings({ filename: `file.${extension}`, contentType: OCTET })).toEqual([]);
    });
});

describe('findAttachmentFindings: double extensions', () => {
    test('flags a document extension followed by an executable one', () => {
        const why = whyOf('invoice.pdf.exe', OCTET);
        expect(why).toContain('The name has two extensions and ends in an executable or script type,');
        expect(why).not.toContain('is an executable or script type that');
    });

    test('is case-insensitive and ignores invisible characters', () => {
        expect(whyOf('INVOICE.PDF.\u{200B}EXE', OCTET)).toContain('two extensions and ends in an executable');
    });

    test('flags when there are more extensions', () => {
        expect(whyOf('a.b.c.scr', OCTET)).toContain('two extensions and ends in an executable');
    });

    test('an empty inner extension (two dots) is not a double extension', () => {
        expect(whyOf('invoice..exe', OCTET)).toContain('.exe is an executable or script type');
    });

    test('a double extension that ends in a harmless type is not flagged', () => {
        expect(findAttachmentFindings({ filename: 'invoice.exe.pdf', contentType: PDF })).toEqual([]);
    });

    test('a name that starts with a dot has its first extension counted as an inner one', () => {
        expect(whyOf('.pdf.exe', OCTET)).toContain('two extensions and ends in an executable');
    });

    test('a single extension is not a double extension', () => {
        expect(whyOf('invoice.exe', OCTET)).not.toContain('two extensions');
    });
});

describe('findAttachmentFindings: macro documents and archives', () => {
    test.each(['docm', 'xlsm', 'pptm'])('flags .%s as a macro-enabled document', (extension) => {
        const why = whyOf(`file.${extension}`, OCTET);
        expect(why).toContain(`.${extension} is a macro-enabled Office format`);
    });

    test.each(['zip', 'rar', '7z', 'tar', 'gz'])('says .%s is an archive format that can contain any file type, as a property of the format', (extension) => {
        const why = whyOf(`file.${extension}`, OCTET);
        expect(why).toBe(`Its extension .${extension} is an archive format; archives can contain any file type. ${CAVEAT}`);
    });

    test('a macro document and an archive are not also called executable', () => {
        expect(whyOf('file.docm', OCTET)).not.toContain('executable or script');
        expect(whyOf('file.zip', OCTET)).not.toContain('executable or script');
    });
});

describe('findAttachmentFindings: link files and plainly active declared types', () => {
    test.each(['webloc', 'url', 'inetloc'])('flags .%s as a link file', (extension) => {
        expect(whyOf(`Home.${extension}`, OCTET)).toBe(`It is a link file, which opens a link when double-clicked. ${CAVEAT}`);
    });

    test('flags the declared type application/x-apple-webloc whatever the name', () => {
        expect(whyOf('notes.bin', 'application/x-apple-webloc')).toBe(`It is a link file, which opens a link when double-clicked. ${CAVEAT}`);
    });

    test('a link file with the link type says so once', () => {
        expect(whyOf('Home.webloc', 'application/x-apple-webloc')).toBe(`It is a link file, which opens a link when double-clicked. ${CAVEAT}`);
    });

    test.each([
        'application/x-sh', 'application/x-shellscript', 'application/x-msdownload', 'application/x-apple-diskimage',
        'application/java-archive', 'text/html', 'image/svg+xml'
    ])('flags the declared type %s whatever the name', (contentType) => {
        expect(whyOf('notes.bin', contentType)).toBe(`Its declared type is one that can run code or active content when opened. ${CAVEAT}`);
    });

    test('compares the declared type on its media type alone', () => {
        expect(whyOf('notes.bin', ' Text/HTML ; charset=utf-8')).toContain('declared type is one that can run code');
    });

    test('ordinary declared types are not flagged', () => {
        expect(findAttachmentFindings({ filename: 'notes.bin', contentType: 'text/plain' })).toEqual([]);
        expect(findAttachmentFindings({ filename: 'notes.bin', contentType: 'application/zip-not-listed' })).toEqual([]);
    });

    test('a type reason and a name reason are listed together, the type reason after the name reasons', () => {
        const why = whyOf('page.html', 'text/html')!;
        expect(why.indexOf('executable or script type')).toBeLessThan(why.indexOf('declared type is one that can run code'));
    });

    test('every reason is listed once, in the order name, trailing space or dot, declared type', () => {
        expect(whyOf('setup.exe ', 'text/html')).toBe(`Its extension .exe is an executable or script type that can run code when opened. The name ends with a space or a dot, which some systems strip so that the real extension is hidden. Its declared type is one that can run code or active content when opened. ${CAVEAT}`);
    });

    test('the link file type is listed after the name reasons', () => {
        expect(whyOf('setup.exe', 'application/x-apple-webloc')).toBe(`Its extension .exe is an executable or script type that can run code when opened. It is a link file, which opens a link when double-clicked. ${CAVEAT}`);
    });
});

describe('findAttachmentFindings: declared type does not fit the name', () => {
    test.each([
        ['pdf', 'application/pdf'],
        ['png', 'image/png'],
        ['jpg', 'image/jpeg'],
        ['jpg', 'image/pjpeg'],
        ['jpeg', 'image/jpeg'],
        ['jpeg', 'image/pjpeg'],
        ['gif', 'image/gif'],
        ['txt', 'text/plain'],
        ['csv', 'text/csv'],
        ['csv', 'application/csv'],
        ['csv', 'application/vnd.ms-excel'],
        ['csv', 'text/plain'],
        ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
        ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
    ])('accepts .%s declared as %s', (extension, contentType) => {
        expect(findAttachmentFindings({ filename: `file.${extension}`, contentType })).toEqual([]);
    });

    test.each(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'txt', 'csv', 'docx', 'xlsx'])('flags .%s declared as something else, without naming the declared type', (extension) => {
        const why = whyOf(`file.${extension}`, 'application/x-msdownload');
        expect(why).toContain(`The declared type does not fit its extension .${extension}.`);
        expect(why).not.toContain('x-msdownload');
    });

    test('a type with parameters, spaces or capitals is compared on its media type alone', () => {
        expect(findAttachmentFindings({ filename: 'a.pdf', contentType: ' Application/PDF ; name="a.pdf"' })).toEqual([]);
        expect(whyOf('a.pdf', ' Image/PNG ; name="a.pdf"')).toContain('does not fit its extension .pdf');
    });

    test('application/octet-stream is never a mismatch', () => {
        expect(findAttachmentFindings({ filename: 'a.pdf', contentType: OCTET })).toEqual([]);
        expect(findAttachmentFindings({ filename: 'a.pdf', contentType: 'Application/Octet-Stream; x=y' })).toEqual([]);
    });

    test('an empty declared type is not a mismatch', () => {
        expect(findAttachmentFindings({ filename: 'a.pdf', contentType: '' })).toEqual([]);
    });

    test('an extension outside the table is never a mismatch', () => {
        expect(findAttachmentFindings({ filename: 'a.xyz', contentType: 'image/png' })).toEqual([]);
    });

    test('a mismatch alone is one finding', () => {
        expect(findAttachmentFindings({ filename: 'photo.jpg', contentType: 'application/zip' })).toHaveLength(1);
    });
});

describe('findAttachmentFindings: trailing whitespace and dots', () => {
    test.each([['report.pdf '], ['report.pdf.'], ['report.pdf\t'], ['report.pdf...'], ['report.pdf \u{00A0}'], ['report ']])('flags %j', (filename) => {
        expect(whyOf(filename, PDF)).toContain('ends with a space or a dot');
    });

    test.each([
        ['a full-width full stop', 'report.pdf\u{FF0E}'],
        ['a dot followed by a zero-width space', 'report.pdf.\u{200B}'],
        ['a space followed by a soft hyphen', 'report.pdf \u{00AD}'],
        ['a dot followed by a control character', 'report.pdf.\u{0001}'],
        ['a dot followed by a byte order mark', 'report.pdf.\u{FEFF}']
    ])('flags %s, which the name hides', (_name, filename) => {
        expect(whyOf(filename, PDF)).toContain('ends with a space or a dot');
    });

    test('an invisible character alone at the end is not a trailing dot or space', () => {
        expect(findAttachmentFindings({ filename: 'report.pdf\u{200B}', contentType: PDF })).toEqual([]);
        expect(findAttachmentFindings({ filename: 'report.pdf\u{0001}', contentType: PDF })).toEqual([]);
    });

    test('looks past the trailing characters to find the real extension', () => {
        expect(whyOf('setup.exe. ', OCTET)).toContain('.exe is an executable or script type');
        expect(whyOf('invoice.pdf.exe. . ', OCTET)).toContain('two extensions and ends in an executable');
        expect(whyOf('setup.exe.\u{200B}', OCTET)).toContain('.exe is an executable or script type');
    });

    test('a name that is only dots and spaces is flagged and has no extension', () => {
        const why = whyOf(' . .', OCTET);
        expect(why).toContain('ends with a space or a dot');
        expect(why).not.toContain('two extensions');
        expect(why).not.toContain('executable');
        expect(why).not.toContain('Its extension');
    });

    test('a dot or space inside the name is fine', () => {
        expect(findAttachmentFindings({ filename: 'my report. final.pdf', contentType: PDF })).toEqual([]);
    });

    test('hostile: a very long run of trailing dots is handled in linear time', () => {
        const filename = `${'a'.repeat(200)}.exe${'.'.repeat(50)}`;
        expect(whyOf(filename, OCTET)).toContain('.exe is an executable or script type');
        expect(whyOf(`a.exe${'.'.repeat(100_000)}`, OCTET)).toContain('too long to check');
    });
});
