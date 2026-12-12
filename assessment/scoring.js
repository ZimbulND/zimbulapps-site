"use strict";
const form=document.getElementById("assessment");
const fr=document.documentElement.lang==="fr";
const tips=fr?["Définissez quelques indicateurs de performance et examinez-les régulièrement.","Documentez un processus récurrent et vérifiez son application.","Désignez un responsable pour chaque processus important.","Mesurez le travail répétitif avant de choisir une automatisation.","Recensez les outils d’IA et leurs usages autorisés.","Définissez une validation humaine pour les décisions importantes.","Exigez des preuves avant de valider les actions réalisées.","Standardisez un processus avant de le déployer.","Définissez les règles de traitement et d’accès aux données.","Mesurez les améliorations par rapport à une situation de référence."]:["Define a small set of performance indicators and review them regularly.","Document a recurring workflow and test consistency.","Assign accountable owners to important processes.","Measure repetitive work before choosing automation.","Create an inventory of AI tools and approved uses.","Define human approval for consequential decisions.","Require evidence before accepting completed actions.","Standardize a process before expanding it.","Define data handling and access rules.","Measure improvement against a baseline."];
const results=document.getElementById("results");
form.addEventListener("change",()=>{results.hidden=true;});
form.addEventListener("submit",event=>{
  event.preventDefault();
  const known=tips.map((_,i)=>({v:document.getElementById("q"+i).value,i})).filter(x=>["0","1","2","3","4"].includes(x.v));
  const score=known.length>=6?Math.round(known.reduce((s,x)=>s+Number(x.v),0)/(known.length*4)*100):null;
  document.getElementById("score").textContent=score===null
    ?(known.length===0
      ?(fr?"Aucune pratique évaluée (0/10) : répondez à au moins six questions avec un niveau de pratique actuel.":"No practices assessed (0/10): answer at least six questions with a current practice level.")
      :(fr?"Informations insuffisantes ("+known.length+"/10 évaluées) : au moins six réponses évaluables sont nécessaires.":"Insufficient information ("+known.length+"/10 assessed): at least six assessable answers are required."))
    :score+"/100";
  document.getElementById("coverage").textContent=(known.length*10)+"% ("+known.length+"/10)";
  const warning=document.getElementById("coverage-warning");
  warning.hidden=known.length===10;
  warning.textContent=known.length===0
    ?(fr?"Aucune pratique évaluée : toutes les réponses sont indiquées comme incertaines ou non applicables.":"No practices assessed: all responses were marked not sure or not applicable.")
    :(known.length<6
      ?(fr?"Résultat incomplet : moins de six pratiques ont été évaluées ; aucun score ni classement prioritaire n’est établi.":"Incomplete assessment: fewer than six practices were assessed; no score or priority ranking is generated.")
      :(fr?"Résultat partiel : certaines pratiques restent non évaluées.":"Partial result: some practices remain unassessed."));
  document.getElementById("report-date").textContent=new Intl.DateTimeFormat(fr?"fr-FR":"en-US",{dateStyle:"long"}).format(new Date());
  const low=known.filter(x=>Number(x.v)<3).sort((a,b)=>Number(a.v)-Number(b.v)).slice(0,3);
  const priority=document.getElementById("priority");
  priority.replaceChildren();
  let recommendations;
  if(known.length===0){
    recommendations=[fr?"Aucune pratique n’a été évaluée (0/10). Répondez à au moins six questions avec un niveau de pratique actuel pour obtenir des résultats préliminaires et des priorités.":"No practices were assessed (0/10). Answer at least six questions with a current practice level to receive preliminary results and priorities."];
  }else if(known.length<6){
    recommendations=[fr?"Informations insuffisantes pour établir des priorités préliminaires ("+known.length+"/10 évaluées). Répondez à au moins six questions avec un niveau de pratique actuel, ou clarifiez les domaines incertains avant de conclure.":"Insufficient information for preliminary priorities ("+known.length+"/10 assessed). Answer at least six questions with a current practice level, or clarify unknown areas before drawing conclusions."];
  }else if(low.length>0){
    recommendations=low.map(x=>tips[x.i]);
  }else if(known.length===10){
    recommendations=[fr?"Vos réponses indiquent des pratiques déclarées solides dans les dix domaines. Envisagez une revue indépendante pour vérifier les preuves, maintenir la régularité et cibler les prochaines améliorations à forte valeur.":"Your responses indicate strong reported practices across all ten areas. Consider an independent review to verify evidence, sustain consistency, and identify high-value next improvements."];
  }else{
    recommendations=[fr?"Les pratiques déclarées sont solides dans les "+known.length+" domaines évalués ; clarifiez les réponses incertaines restantes et vérifiez les preuves avant de conclure.":"Reported practices are strong in the "+known.length+" assessed areas; clarify the remaining unknown answers and verify evidence before drawing conclusions."];
  }
  for(const recommendation of recommendations){const li=document.createElement("li");li.textContent=recommendation;priority.appendChild(li);}
  const scoreMeter=document.getElementById("score-meter");
  scoreMeter.hidden=score===null;
  scoreMeter.value=score===null?0:score;
  document.getElementById("coverage-meter").value=known.length*10;
  results.hidden=false;results.focus();
});
document.getElementById("print-results").addEventListener("click",()=>{if(!results.hidden)window.print();});
