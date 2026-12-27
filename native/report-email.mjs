import {createHash} from 'node:crypto';
import {brandedMessage} from './email-brand.mjs';

const valid = s => typeof s === 'string' && s.length <= 254 &&
  /^[a-z0-9_+%.-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(s);

export function recipient(data) {
  const to = data.recipient?.trim();
  return valid(to) && to === data.confirmRecipient?.trim() ? to : null;
}

export function reportMailer(env, origin, fetcher=fetch) {
  if (env.HG_REPORT_EMAIL_ENABLED !== '1') return null;
  const {RESEND_API_KEY:key, HG_EMAIL_FROM:from, HG_OWNER_EMAIL:owner} = env;
  if (!key || !from || !valid(owner) || !origin.startsWith('https://') || new URL(origin).origin !== origin) {
    console.error('Report email disabled. Check HTTPS origin and Resend configuration.');
    return null;
  }
  return async (to,code,active) => {
    if (!valid(to) || !/^[A-Za-z0-9_-]{24}$/.test(code)) return false;
    const body = JSON.stringify({
      from,to:[to],reply_to:owner,subject:'Your Home Guard inspection report is ready',
      ...brandedMessage({title:'Your inspection report is ready',
        intro:'Open the client portal and enter the code below. It expires seven days after release. Keep it private. If you have questions about your findings, reply to this email.',
        rows:[['Access code',code]],action:'Open client portal',url:origin+'/portal'})
    });
    const id='report/'+createHash('sha256').update(code).digest('hex');
    for(let attempt=0;attempt<2;attempt++) {
      if(attempt) await new Promise(resolve=>setTimeout(resolve,1000));
      try { if(!await active()) return false; } catch { return false; }
      try {
        const response=await fetcher('https://api.resend.com/emails',{
          method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),body,
          headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','Idempotency-Key':id}
        });
        if(response.ok) {
          const result=await response.json();
          if(typeof result?.id==='string' && result.id) return true;
        } else if(response.status<500 && response.status!==429) return false;
      } catch { /* Never log response bodies or report credentials. */ }
    }
    return false;
  };
}
