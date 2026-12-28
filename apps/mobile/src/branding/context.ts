// The customer brand the screens draw (logo file, size, plate), filled by CustomerBrandProvider. A separate module so
// components that only read it (VisitorFrame, the design gallery) do not pull in the provider's storage and sync.
import { createContext, useContext } from "react";

export interface CustomerBrand {
  /** the company name: the logo's accessible name */
  name: string;
  uri: string;
  width: number;
  height: number;
  /** the light logo on a dark theme (no dark variant): drawn on a white plate */
  plate: boolean;
}
export const CustomerBrandContext = createContext<CustomerBrand | null>(null);
/** The brand of the current event, null without one (and outside the provider, e.g. in the design gallery). */
export const useCustomerBrand = () => useContext(CustomerBrandContext);
