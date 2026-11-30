/**
 * A small, strict reader for the XML a BluOS player answers with.
 *
 * BluOS replies are tiny documents: one root element, attributes, child elements holding text,
 * and the odd list (`<actions>`, `<preset>`, `<slave>`). A general XML library would be a new
 * dependency for that, and the regular expressions other adapters use read attributes well but
 * cannot tell a malformed reply from a well-formed one. This parses exactly that subset and
 * refuses anything else, so a truncated or garbled reply surfaces as an error instead of as a
 * state with missing fields.
 *
 * Deliberately unsupported: DOCTYPE (and with it entity declarations and their expansion) and
 * namespaces, neither of which BluOS uses.
 */

export type BluOsXmlElement = {
  name: string;
  attributes: Record<string, string>;
  children: BluOsXmlElement[];
  /** The element's own text, decoded and trimmed; text inside child elements is not included. */
  text: string;
};

export class BluOsXmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BluOsXmlError';
  }
}

/** Far above any real reply (a /Status is ~1–2 KB, a long /Playlist page a few hundred KB). */
const MAX_XML_LENGTH = 2 * 1024 * 1024;
const MAX_DEPTH = 32;

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_.:-]/;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * Decode the five predefined entities and numeric character references.
 *
 * An ampersand that does not start one of those is kept as it is rather than rejected: the
 * BluOS documentation itself prints raw `&` inside URLs, and a player that did the same would
 * otherwise lose a whole reply over one artwork link.
 */
export function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,4});/g, (match, body: string) => {
    if (body.startsWith('#x')) {
      return fromCodePointSafe(Number.parseInt(body.slice(2), 16)) ?? match;
    }
    if (body.startsWith('#')) {
      return fromCodePointSafe(Number.parseInt(body.slice(1), 10)) ?? match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

function fromCodePointSafe(code: number): string | null {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return null;
  if (code >= 0xd800 && code <= 0xdfff) return null;
  return String.fromCodePoint(code);
}

/** Parse a BluOS reply and return its root element. Throws `BluOsXmlError` when malformed. */
export function parseBluOsXml(xml: string): BluOsXmlElement {
  if (typeof xml !== 'string') {
    throw new BluOsXmlError('reply is not text');
  }
  if (xml.length > MAX_XML_LENGTH) {
    throw new BluOsXmlError(`reply too large (${xml.length} characters)`);
  }
  const reader = new Reader(xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml);
  return reader.document();
}

class Reader {
  private pos = 0;

  constructor(private readonly src: string) {}

  public document(): BluOsXmlElement {
    this.skipMisc();
    if (this.pos >= this.src.length) {
      throw new BluOsXmlError('empty reply');
    }
    if (this.src[this.pos] !== '<') {
      throw this.error('expected a root element');
    }
    const root = this.element(0);
    this.skipMisc();
    if (this.pos < this.src.length) {
      throw this.error('content after the root element');
    }
    return root;
  }

  /** Whitespace, comments and processing instructions, which may surround the root. */
  private skipMisc(): void {
    for (;;) {
      this.skipWhitespace();
      if (this.startsWith('<?')) {
        this.skipPast('?>', 'unterminated processing instruction');
      } else if (this.startsWith('<!--')) {
        this.skipPast('-->', 'unterminated comment');
      } else if (this.startsWith('<!DOCTYPE') || this.startsWith('<!doctype')) {
        throw this.error('DOCTYPE is not accepted');
      } else {
        return;
      }
    }
  }

  private element(depth: number): BluOsXmlElement {
    if (depth >= MAX_DEPTH) {
      throw this.error('elements nested too deeply');
    }
    this.expect('<');
    const name = this.name();
    const attributes = this.attributes();
    const node: BluOsXmlElement = { name, attributes, children: [], text: '' };
    if (this.startsWith('/>')) {
      this.pos += 2;
      return node;
    }
    this.expect('>');
    const textParts: string[] = [];
    for (;;) {
      if (this.pos >= this.src.length) {
        throw this.error(`unterminated element <${name}>`);
      }
      if (this.startsWith('</')) {
        this.pos += 2;
        const closing = this.name();
        if (closing !== name) {
          throw this.error(`mismatched closing tag </${closing}> for <${name}>`);
        }
        this.skipWhitespace();
        this.expect('>');
        node.text = textParts.join('').trim();
        return node;
      }
      if (this.startsWith('<!--')) {
        this.skipPast('-->', 'unterminated comment');
        continue;
      }
      if (this.startsWith('<![CDATA[')) {
        const start = this.pos + 9;
        const end = this.src.indexOf(']]>', start);
        if (end < 0) throw this.error('unterminated CDATA section');
        textParts.push(this.src.slice(start, end));
        this.pos = end + 3;
        continue;
      }
      if (this.startsWith('<?')) {
        this.skipPast('?>', 'unterminated processing instruction');
        continue;
      }
      if (this.startsWith('<!')) {
        throw this.error('markup declarations are not accepted');
      }
      if (this.src[this.pos] === '<') {
        node.children.push(this.element(depth + 1));
        continue;
      }
      const next = this.src.indexOf('<', this.pos);
      const end = next < 0 ? this.src.length : next;
      textParts.push(decodeXmlEntities(this.src.slice(this.pos, end)));
      this.pos = end;
    }
  }

  private attributes(): Record<string, string> {
    const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
    for (;;) {
      const hadWhitespace = this.skipWhitespace();
      const ch = this.src[this.pos];
      if (ch === undefined) {
        throw this.error('unterminated start tag');
      }
      if (ch === '>' || this.startsWith('/>')) {
        return attributes;
      }
      if (!hadWhitespace) {
        throw this.error('expected whitespace between attributes');
      }
      const name = this.name();
      this.skipWhitespace();
      this.expect('=');
      this.skipWhitespace();
      const quote = this.src[this.pos];
      if (quote !== '"' && quote !== "'") {
        throw this.error(`attribute ${name} is not quoted`);
      }
      const end = this.src.indexOf(quote, this.pos + 1);
      if (end < 0) {
        throw this.error(`unterminated value for attribute ${name}`);
      }
      const rawValue = this.src.slice(this.pos + 1, end);
      if (rawValue.includes('<')) {
        throw this.error(`attribute ${name} contains '<'`);
      }
      if (Object.prototype.hasOwnProperty.call(attributes, name)) {
        throw this.error(`duplicate attribute ${name}`);
      }
      attributes[name] = decodeXmlEntities(rawValue);
      this.pos = end + 1;
    }
  }

  private name(): string {
    const start = this.pos;
    const first = this.src[this.pos];
    if (first === undefined || !NAME_START.test(first)) {
      throw this.error('expected a name');
    }
    this.pos += 1;
    while (this.pos < this.src.length && NAME_CHAR.test(this.src[this.pos] as string)) {
      this.pos += 1;
    }
    return this.src.slice(start, this.pos);
  }

  private skipWhitespace(): boolean {
    const start = this.pos;
    while (this.pos < this.src.length) {
      const code = this.src.charCodeAt(this.pos);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
      this.pos += 1;
    }
    return this.pos > start;
  }

  private skipPast(marker: string, message: string): void {
    const end = this.src.indexOf(marker, this.pos);
    if (end < 0) throw this.error(message);
    this.pos = end + marker.length;
  }

  private startsWith(token: string): boolean {
    return this.src.startsWith(token, this.pos);
  }

  private expect(token: string): void {
    if (!this.startsWith(token)) {
      throw this.error(`expected '${token}'`);
    }
    this.pos += token.length;
  }

  private error(message: string): BluOsXmlError {
    return new BluOsXmlError(`${message} at offset ${this.pos}`);
  }
}

/** The first direct child with this name, or null. */
export function xmlChild(element: BluOsXmlElement, name: string): BluOsXmlElement | null {
  return element.children.find((child) => child.name === name) ?? null;
}

/** Every direct child with this name, in document order. */
export function xmlChildren(element: BluOsXmlElement, name: string): BluOsXmlElement[] {
  return element.children.filter((child) => child.name === name);
}

/** The text of the first direct child with this name, or null when there is no such child. */
export function xmlChildText(element: BluOsXmlElement, name: string): string | null {
  const child = xmlChild(element, name);
  return child ? child.text : null;
}
