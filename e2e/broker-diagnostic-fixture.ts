import { isCurrentPhaseDDiagnosticPreviewVersion, serializePhaseDDiagnosticExport, type PhaseDDiagnosticExport } from "../src/lib/broker-diagnostics";

type Identity={id:string;configVersion:number;environmentFingerprint:string};
/** Isolated transport double. It never opens a dialog or writes a real file. */
export class BrokerDiagnosticFixture {
  private readonly previews=new Set<string>();
  private validate(request:Record<string,unknown>,connection:Identity|undefined):{document:PhaseDDiagnosticExport;format:"markdown"|"json"} {
    if(request.format!=="markdown"&&request.format!=="json")throw new Error("Invalid diagnostic fixture format.");
    const document=request.document as PhaseDDiagnosticExport|undefined;
    if(!document||!isCurrentPhaseDDiagnosticPreviewVersion(document.exportVersion,document.exportVersion))throw new Error("Diagnostic fixture renderer version mismatch.");
    if(!connection||document.environment?.connectionId!==connection.id||document.environment.configVersion!==connection.configVersion||document.environment.fingerprint!==connection.environmentFingerprint)throw new Error("Diagnostic fixture identity changed.");
    if(document.topicSnapshot?.connectionId!==connection.id)throw new Error("Diagnostic fixture snapshot identity mismatch.");
    return {document,format:request.format};
  }
  preview(request:Record<string,unknown>,connection:Identity|undefined):string {
    const {document,format}=this.validate(request,connection);
    const content=serializePhaseDDiagnosticExport(document,format);
    this.previews.add(JSON.stringify([format,document]));
    while(this.previews.size>8)this.previews.delete(this.previews.values().next().value!);
    return content;
  }
  export(request:Record<string,unknown>,connection:Identity|undefined,cancelled:boolean) {
    const {document,format}=this.validate(request,connection);
    if(!this.previews.has(JSON.stringify([format,document])))throw new Error("An exact format/document preview is required by the diagnostic fixture.");
    if(typeof request.defaultName!=="string"||!request.defaultName||/[\\/]/.test(request.defaultName))throw new Error("Invalid diagnostic fixture filename.");
    const content=serializePhaseDDiagnosticExport(document,format);
    return {format,cancelled,path:cancelled?null:`/isolated-fixture/${request.defaultName}`,bytes:cancelled?0:new TextEncoder().encode(content).length};
  }
}
