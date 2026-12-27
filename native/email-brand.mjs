const escape = value => String(value).replace(/[&<>"]/g, ch => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;'
})[ch]);

// Text branding remains visible when remote images are blocked.
export function brandedMessage({title, intro, rows=[], action, url}) {
  const name = 'Home Guard Inspections';
  const motto = 'Loyal to the Buyer. Not to the Deal.';
  const text = [name,title,intro,rows.map(([k,v])=>k+': '+v).join('\n'),
    url && action+': '+url,motto,'Home Guard Inspections LLC | (563) 724-5520 | https://hginspections.com']
    .filter(Boolean).join('\n\n');
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#edf1f5;font-family:Arial,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:20px 8px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;text-align:left;background:#fff">
<tr><td style="background:#0f172a;border-bottom:5px solid #ea580c;padding:24px;color:white;font-weight:bold;font-size:18px"><span style="border:2px solid #fb923c;padding:5px;color:#fff">HG</span>&nbsp; ${name}</td></tr>
<tr><td style="padding:24px;line-height:1.55;font-size:16px">
<h1 style="font-size:25px;line-height:1.2;margin:0 0 14px">${escape(title)}</h1><p>${escape(intro)}</p>
${rows.map(([k,v])=>`<div style="padding:10px 12px;background:#f5f7fa;border-bottom:1px solid #dce3eb;overflow-wrap:anywhere;word-break:break-word"><strong style="font-size:13px;color:#475569">${escape(k)}</strong><br>${escape(v).replaceAll('\n','<br>')}</div>`).join('')}
${url?`<p style="margin:24px 0 6px"><a style="background:#0f172a;border-left:5px solid #ea580c;display:inline-block;color:white;text-decoration:none;font-weight:bold;padding:12px 18px" href="${escape(url)}">${escape(action)}</a></p>`:''}
</td></tr><tr><td style="padding:20px 24px;border-top:1px solid #dce3eb;color:#475569;font-size:14px;line-height:1.7">
<strong style="color:#0f172a">${motto}</strong><br>Home Guard Inspections LLC<br>
<a style="color:#9a3412" href="tel:+15637245520">(563) 724-5520</a> &nbsp; <a style="color:#9a3412" href="https://hginspections.com">hginspections.com</a>
</td></tr></table></td></tr></table></body></html>`;
  return {html,text};
}
