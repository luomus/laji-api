import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as htmlPdf from "html-pdf-chrome";
import * as sanitizeHtml from "sanitize-html";
import { randomBytes } from "crypto";

// Tags that can load or navigate to arbitrary resources.
const blockedTags = ["script", "iframe", "frame", "frameset", "object", "embed", "meta", "base", "form", "audio", "video", "source", "track"];

@Injectable()
export class HtmlToPdfService {
	constructor(private config: ConfigService) {}

	async htmlToPdf(html: string) {
		html = sanitizeHtml(html, {
			allowedTags: false,
			allowVulnerableTags: true,
			allowedAttributes: false,
			exclusiveFilter: function(frame: any) {
				if (frame.tag === "link") {
					return !/(^|\s)stylesheet(\s|$)/i.test(frame.attribs.rel || "");
				}
				return blockedTags.includes(frame.tag);
			},
			disallowedTagsMode: "discard",
			allowedSchemes: [ "http", "https", "data"],
			allowedSchemesAppliedToAttributes: [ "href", "src", "cite" ],
			allowProtocolRelative: true
		});
		// The CSP limits subresources to https and data, and blocks scripts except our nonce'd one (so event handler attributes are inert).
		// Restricting which hosts https resolves to is up to the Chrome machine's proxy.
		const nonce = randomBytes(16).toString("base64");
		// eslint-disable-next-line max-len
		const csp = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; font-src https: data:; style-src 'unsafe-inline' https:; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">`;
		const script = `<script type="application/javascript" nonce="${nonce}">await document.fonts.ready;</script>`;
		html = /<head[\s>]/i.test(html)
			? html.replace(/<head(\s[^>]*)?>/i, m => m + csp).replace("</head>", script + "</head>")
			: csp + html + script;
		const pdf =	(await htmlPdf.create(html, {
			port: this.config.get("CHROME_PORT"),
			host: this.config.get("CHROME_HOST"),
			timeout: 30000,
			printOptions: {
				paperWidth: 8.27,
				paperHeight: 11.69,
				marginTop: 0,
				marginBottom: 0,
				marginLeft: 0,
				marginRight: 0
			}
		})).toBuffer();
		return pdf;
	}
}
