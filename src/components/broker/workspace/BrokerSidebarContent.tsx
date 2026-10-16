import {createContext,useContext,type ReactNode} from "react";
import {createPortal} from "react-dom";

// A stable shell host moves presentation only; the page retains its controller.
// Undefined means a standalone entrypoint and deliberately renders in place.
export const BrokerSidebarContext=createContext<HTMLElement|null|undefined>(undefined);
export function BrokerSidebarContent({children}:{children:ReactNode}) {
 const target=useContext(BrokerSidebarContext);
 if(target===undefined)return <>{children}</>;
 return target?createPortal(children,target):null;
}
