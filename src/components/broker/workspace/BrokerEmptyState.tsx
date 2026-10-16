import type {ReactNode} from "react";
import {FolderTree} from "lucide-react";
export function BrokerEmptyState({title,children,actions}:{title:string;children:ReactNode;actions?:ReactNode}) {
 return <section className="broker-empty-state"><div className="broker-empty-icon" aria-hidden="true"><FolderTree size={26}/></div><h2>{title}</h2><div className="broker-empty-description">{children}</div>{actions&&<div className="broker-empty-actions">{actions}</div>}</section>;
}
