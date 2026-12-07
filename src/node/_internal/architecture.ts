export function nodeArchitecture(machine: string): NodeJS.Architecture {
    switch (machine) {
        case 'x86_64':
        case 'amd64':
            return 'x64';
        case 'i386':
        case 'i686':
            return 'ia32';
        case 'aarch64':
        case 'arm64':
            return 'arm64';
        default:
            return machine as NodeJS.Architecture;
    }
}
