import path from 'node:path';

export class InvocationError extends Error {
    override readonly name = 'InvocationError';
}

/** Independent checks ensure a single mutated guard cannot activate a runtime on import. */
export async function launchIfSelected(
    isMain: boolean,
    entryPath: string,
    argv: readonly string[],
    launch: (args: readonly string[]) => Promise<void>
): Promise<void> {
    if(!isMain) {
        return;
    }
    const script = argv.at(1);
    if(script === undefined || path.resolve(script) !== entryPath) {
        throw new InvocationError('Bun did not invoke the storage check entry directly');
    }
    await launch(argv.slice(2));
}
