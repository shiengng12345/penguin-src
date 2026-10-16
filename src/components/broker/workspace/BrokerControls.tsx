import {forwardRef,type ComponentProps} from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
export const BrokerButton=forwardRef<HTMLButtonElement,ComponentProps<typeof Button>>(({className="",variant="outline",...props},ref)=><Button ref={ref} variant={variant} data-broker-variant={variant} className={`broker-control ${className}`} {...props}/>);
BrokerButton.displayName="BrokerButton";
export const BrokerInput=forwardRef<HTMLInputElement,ComponentProps<typeof Input>>(({className="",...props},ref)=><Input ref={ref} className={`broker-input ${className}`} {...props}/>);
BrokerInput.displayName="BrokerInput";
