// A small single-page PDF writer. Drawing coordinates are CSS px with y down (1 px = 0.75 pt).

const PT_PER_PX = 0.75;

export const num = (v: number): string => {
    const s = v.toFixed(3);
    return s.endsWith('.000') ? s.slice(0, -4) : s;
};

async function deflate(data: Uint8Array): Promise<Uint8Array> {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Content of one page: append operators with op(), then build(). */
export class PdfPage {
    private readonly ops: string[] = [];
    private readonly alphas = new Map<string, number>();
    private readonly images: { width: number; height: number; rgb: Uint8Array }[] = [];

    /** @param width @param height page size in CSS px */
    constructor(readonly width: number, readonly height: number) {
        this.op(`${PT_PER_PX} 0 0 ${-PT_PER_PX} 0 ${num(height * PT_PER_PX)} cm`);
    }

    op(s: string): void { this.ops.push(s); }

    /** Selects fill and stroke opacity; wrap in q … Q to limit it. */
    alpha(value: number): void {
        const key = num(Math.min(1, Math.max(0, value)));
        let i = this.alphas.get(key);
        if (i === undefined) this.alphas.set(key, i = this.alphas.size);
        this.op(`/A${i} gs`);
    }

    /** Places 8-bit RGB pixels (rows top to bottom) into the rectangle, without loss. */
    image(x: number, y: number, w: number, h: number, width: number, height: number, rgb: Uint8Array): void {
        this.op(`q ${num(w)} 0 0 ${num(-h)} ${num(x)} ${num(y + h)} cm /Im${this.images.length} Do Q`);
        this.images.push({ width, height, rgb });
    }

    async build(): Promise<Blob> {
        const enc = new TextEncoder();
        const parts: Uint8Array[] = [];
        const offsets: number[] = [];
        let pos = 0;
        const add = (chunk: string | Uint8Array) => {
            const bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
            parts.push(bytes); pos += bytes.byteLength;
        };
        const object = (body: string) => { offsets.push(pos); add(`${offsets.length} 0 obj\n${body}\nendobj\n`); };
        const stream = async (dict: string, data: Uint8Array) => {
            const packed = await deflate(data);
            offsets.push(pos);
            add(`${offsets.length} 0 obj\n<< ${dict} /Filter /FlateDecode /Length ${packed.byteLength} >>\nstream\n`);
            add(packed);
            add('\nendstream\nendobj\n');
        };

        // Objects: 1 catalog, 2 page tree, 3 page, 4 content, 5… images
        add('%PDF-1.5\n');
        object('<< /Type /Catalog /Pages 2 0 R >>');
        object('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
        const states = [...this.alphas].map(([a, i]) => `/A${i} << /ca ${a} /CA ${a} >>`).join(' ');
        const xobjects = this.images.map((_, i) => `/Im${i} ${5 + i} 0 R`).join(' ');
        object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(this.width * PT_PER_PX)} ${num(this.height * PT_PER_PX)}]` +
               ` /Group << /S /Transparency /CS /DeviceRGB >>` +
               ` /Resources << /ExtGState << ${states} >> /XObject << ${xobjects} >> >> /Contents 4 0 R >>`);
        await stream('', enc.encode(this.ops.join('\n')));
        for (const im of this.images) {
            await stream(`/Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /DeviceRGB /BitsPerComponent 8`, im.rgb);
        }

        const xref = pos;
        add(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n` +
            offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
            `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
        return new Blob(parts as BlobPart[], { type: 'application/pdf' });
    }
}
